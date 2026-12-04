import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  type PluginHookRegistration,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import type { OpenAsyncKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeWhatsAppDurableInboundMessage } from "./inbound/durable-payload.js";
import {
  createWhatsAppDurableInboundMessageId,
  createWhatsAppDurableInboundQueue,
} from "./inbound/durable-receive.js";
import { resetUnresolvedStaffMessages } from "./inbound/staff-chat-lookup.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_MESSAGES_CFG,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  openInboxMonitor,
  resetWebInboundDedupeForTests,
  startInboxMonitor,
  waitForInboundWorkDrained,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppRuntime, setWhatsAppRuntime } from "./runtime.js";

type Inbox = Awaited<ReturnType<typeof openInboxMonitor>>;

const guestJid = "999@s.whatsapp.net";
const guestLid = "777@lid";
const replyJid = "441134960999@s.whatsapp.net";
const PAST_CHAT_LOOKUP_WAIT_MS = 2_300;

function configureStaffPause(minutes: number) {
  mockLoadConfig.mockReturnValue({
    channels: { whatsapp: { allowFrom: ["*"], staffPause: { minutes } } },
    messages: DEFAULT_MESSAGES_CFG,
  });
}

function freezeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const startMs = Date.UTC(2026, 10, 21, 15, 0, 0);
  vi.setSystemTime(startMs);
  return startMs;
}

function collectPausedMessages() {
  const messageIds: string[] = [];
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "booking-identity",
    hookName: "paused_message",
    handler: (async (event: { messageId: string }) => {
      messageIds.push(event.messageId);
    }) as PluginHookRegistration["handler"],
  });
  initializeGlobalHookRunner(registry);
  return messageIds;
}

function chatMessage(params: {
  id: string;
  sentAtMs?: number;
  fromMe?: boolean;
  remoteJid?: string;
  remoteJidAlt?: string;
}) {
  return {
    key: {
      id: params.id,
      fromMe: params.fromMe ?? false,
      remoteJid: params.remoteJid ?? guestJid,
      ...(params.remoteJidAlt ? { remoteJidAlt: params.remoteJidAlt } : {}),
    },
    message: { conversation: `text of ${params.id}` },
    messageTimestamp: params.sentAtMs === undefined ? undefined : params.sentAtMs / 1000,
  };
}

function emitMessage(sock: Inbox["sock"], message: ReturnType<typeof chatMessage>) {
  sock.ev.emit("messages.upsert", { type: "notify", messages: [message] });
}

function emitGuestMessages(sock: Inbox["sock"], idPrefix: string) {
  for (const remoteJid of [guestJid, "888@s.whatsapp.net"]) {
    sock.ev.emit(
      "messages.upsert",
      buildNotifyMessageUpsert({
        id: `${idPrefix}-${remoteJid}`,
        remoteJid,
        text: "thanks",
        timestamp: Math.floor(Date.now() / 1000),
      }),
    );
  }
}

function agentSenders(onMessage: ReturnType<typeof vi.fn>) {
  return onMessage.mock.calls
    .map(([message]) => (message as { platform: { senderE164: string } }).platform.senderE164)
    .toSorted();
}

async function withInbox<T>(run: (inbox: Inbox) => Promise<T>): Promise<T> {
  const inbox = await openInboxMonitor();
  try {
    return await run(inbox);
  } finally {
    await inbox.listener.close();
  }
}

async function withLiveConfigInbox<T>(run: (inbox: Inbox) => Promise<T>): Promise<T> {
  const onMessage = vi.fn();
  const { listener, sock } = await startInboxMonitor(onMessage, {
    loadConfig: () => mockLoadConfig() as never,
  });
  try {
    return await run({ onMessage, listener, sock });
  } finally {
    await listener.close();
  }
}

async function restartGatewayWithEmptyQueue() {
  resetWebInboundDedupeForTests();
  resetUnresolvedStaffMessages();
  (await import("./inbound/staff-pause.js")).resetStaffPauses();
  const runtime = getWhatsAppRuntime();
  const stateDir = `/tmp/openclaw-whatsapp-recovery-${Date.now()}-${Math.random()}`;
  setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, resolveStateDir: () => stateDir } });
}

async function enqueueUncompletedRow(message: ReturnType<typeof chatMessage>, receivedAt: number) {
  await createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID).enqueue(
    createWhatsAppDurableInboundMessageId(message.key),
    { message: serializeWhatsAppDurableInboundMessage(message), receivedAt },
    { laneKey: message.key.remoteJid },
  );
}

const STATE_SETTLE_TIMEOUT_MS = 30_000;

function refuseStoreWrites(namespace: string, store: object) {
  const runtime = getWhatsAppRuntime();
  const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = (options) =>
    options.namespace === namespace ? (store as never) : runtime.state.openKeyedStore(options);
  setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, openKeyedStore } });
  return () => {
    const current = getWhatsAppRuntime();
    setWhatsAppRuntime({
      ...current,
      state: { ...current.state, openKeyedStore: runtime.state.openKeyedStore },
    });
  };
}

const storeFull = () =>
  Promise.reject(
    Object.assign(new Error("store is full"), {
      name: "PluginStateStoreError",
      code: "PLUGIN_STATE_LIMIT_EXCEEDED",
    }),
  );

function recordOpenedStores() {
  const runtime = getWhatsAppRuntime();
  const namespaces: string[] = [];
  const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = (options) => {
    namespaces.push(options.namespace);
    return runtime.state.openKeyedStore(options);
  };
  setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, openKeyedStore } });
  return namespaces;
}

function answerSendsWithRequestedId(sock: Inbox["sock"]) {
  const messageIds: string[] = [];
  sock.sendMessage.mockImplementation(
    async (_jid: string, _content: unknown, options: { messageId: string }) => {
      messageIds.push(options.messageId);
      return { key: { id: options.messageId } };
    },
  );
  return messageIds;
}

async function captureLog() {
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-staff-log-"));
  const logPath = path.join(logDir, "whatsapp.log");
  setLoggerOverride({ level: "trace", file: logPath });
  return {
    lines: async () =>
      (await fs.readFile(logPath, "utf8").catch(() => "")).split("\n").filter(Boolean),
    remove: () => fs.rm(logDir, { recursive: true, force: true }),
  };
}

const REDELIVERY_WARNING =
  "failed normalizing a redelivered WhatsApp inbound; no read receipt sent";

async function waitForStaffRowAttempt(staffReply: ReturnType<typeof chatMessage>) {
  const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
  const staffRowId = createWhatsAppDurableInboundMessageId(staffReply.key);
  await vi.waitFor(async () => {
    const unsettled = await queue.listUnsettled?.();
    expect(unsettled?.pending.some((row) => row.id === staffRowId && row.attempts > 0)).toBe(true);
  }, STATE_SETTLE_TIMEOUT_MS);
}

function readReceiptIds(sock: Inbox["sock"]) {
  return sock.readMessages.mock.calls.flatMap(([keys]: [Array<{ id: string }>]) =>
    keys.map((key) => key.id),
  );
}

async function waitForSettledRows() {
  const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
  await vi.waitFor(async () => {
    expect(await queue.listUnsettled?.()).toEqual({ pending: [], claims: [] });
  }, STATE_SETTLE_TIMEOUT_MS);
  await waitForInboundWorkDrained();
}

describe("WhatsApp staff pause recovery", () => {
  installWebMonitorInboxUnitTestHooks();
  beforeEach(() => {
    const runtime = getWhatsAppRuntime();
    const keyedStoreDir = runtime.state.resolveStateDir();
    const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = (options) =>
      createPluginStateKeyedStoreForTests("whatsapp", {
        ...options,
        env: { ...process.env, OPENCLAW_STATE_DIR: keyedStoreDir },
      });
    setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, openKeyedStore } });
  });

  afterEach(() => {
    resetGlobalHookRunner();
  });

  it("pauses a guest message that arrives while the LID lookup of a staff message does not answer", async () => {
    configureStaffPause(30);
    await withInbox(async ({ onMessage, sock }) => {
      const lookupStarted = Promise.withResolvers<void>();
      const lidMapping: Record<string, unknown> = sock.signalRepository.lidMapping;
      lidMapping.getLIDForPN = vi
        .fn()
        .mockImplementationOnce(() => {
          lookupStarted.resolve();
          return new Promise(() => {});
        })
        .mockResolvedValue(null);
      emitMessage(sock, chatMessage({ id: "staff-lookup", sentAtMs: Date.now(), fromMe: true }));
      await lookupStarted.promise;
      emitGuestMessages(sock, "during-lookup");
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("waits for the stored pauses once when a guest message arrives and the pause store does not answer", async () => {
    configureStaffPause(30);
    const runtime = getWhatsAppRuntime();
    const readPauses = vi.fn(() => new Promise<never>(() => {}));
    const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = (options) =>
      options.namespace === "whatsapp.staff-pauses"
        ? ({ entries: readPauses } as never)
        : runtime.state.openKeyedStore(options);
    setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, openKeyedStore } });
    await withInbox(async ({ onMessage, sock }) => {
      emitGuestMessages(sock, "hung-store");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
      expect(readPauses).toHaveBeenCalledTimes(1);
    });
  });

  it("recognizes the late echo of a gateway send after the send left the in-memory record", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    await withInbox(async ({ listener, onMessage, sock }) => {
      const [replyId] = answerSendsWithRequestedId(sock);
      await listener.sendMessage(replyJid, "your table is ready");
      resetWebInboundDedupeForTests();
      emitMessage(
        sock,
        chatMessage({ id: replyId ?? "", sentAtMs: startMs, fromMe: true, remoteJid: replyJid }),
      );
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "after-late-echo");
      await waitForInboundWorkDrained();

      expect(handedOver).toEqual([]);
      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
  });

  it("starts no new pause when WhatsApp delivers a staff message without a timestamp under its LID after the pause ended", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await withInbox(async ({ onMessage, sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue(guestJid);
      emitMessage(sock, chatMessage({ id: "staff-alias", fromMe: true }));
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 31 * 60_000);
      emitMessage(sock, chatMessage({ id: "staff-alias", fromMe: true, remoteJid: guestLid }));
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "after-alias");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
  });

  it.each([
    { name: "keeps the pause end", sentAgoMs: 0, claimedAtReceipt: false, replayAtMs: 6 * 60_000 },
    {
      name: "starts no pause for a message too old for the pause at receipt",
      sentAgoMs: 6 * 60_000,
      claimedAtReceipt: false,
      replayAtMs: 60_000,
    },
    {
      name: "starts no pause for an own send that a plugin claimed at receipt",
      sentAgoMs: 0,
      claimedAtReceipt: true,
      replayAtMs: 60_000,
    },
  ])(
    "uses the decision made at receipt when a staff message is replayed after a restart with a longer configured pause: $name",
    async ({ sentAgoMs, claimedAtReceipt, replayAtMs }) => {
      const startMs = freezeClock();
      configureStaffPause(5);
      if (claimedAtReceipt) {
        const registry = createEmptyPluginRegistry();
        addTestHook({
          registry,
          pluginId: "booking-identity",
          hookName: "staff_message",
          handler: (async () => ({ ownSend: true })) as PluginHookRegistration["handler"],
        });
        initializeGlobalHookRunner(registry);
      }
      const staffReply = chatMessage({
        id: "staff-replayed",
        sentAtMs: startMs - sentAgoMs,
        fromMe: true,
      });
      await withInbox(async ({ sock }) => {
        emitMessage(sock, staffReply);
        await waitForInboundWorkDrained();
      });

      await restartGatewayWithEmptyQueue();
      resetGlobalHookRunner();
      configureStaffPause(30);
      vi.setSystemTime(startMs + replayAtMs);
      await enqueueUncompletedRow(staffReply, startMs);
      const senders = await withInbox(async ({ onMessage, sock }) => {
        await waitForSettledRows();
        emitGuestMessages(sock, "after-replay");
        await waitForInboundWorkDrained();
        return agentSenders(onMessage);
      });

      expect(senders).toEqual(["+888", "+999"]);
    },
  );

  it("hands over a held guest message once and keeps it held when its row is replayed after a restart past the pause end", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    const guestNote = chatMessage({ id: "guest-held", sentAtMs: startMs + 60_000 });
    await withInbox(async ({ sock }) => {
      emitMessage(sock, chatMessage({ id: "staff-start", sentAtMs: startMs, fromMe: true }));
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 60_000);
      emitMessage(sock, guestNote);
      await waitForInboundWorkDrained();
    });

    await restartGatewayWithEmptyQueue();
    vi.setSystemTime(startMs + 2 * 24 * 60 * 60_000);
    await enqueueUncompletedRow(guestNote, startMs + 60_000);
    const senders = await withInbox(async ({ onMessage }) => {
      await waitForSettledRows();
      return agentSenders(onMessage);
    });

    expect(senders).toEqual([]);
    expect(handedOver).toEqual(["staff-start", "guest-held"]);
  });

  it("starts no pause and hands nothing over when a staff message decided under a pause is replayed after the pause was turned off", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const staffReply = chatMessage({ id: "staff-before-off", sentAtMs: startMs, fromMe: true });
    await withInbox(async ({ sock }) => {
      emitMessage(sock, staffReply);
      await waitForInboundWorkDrained();
    });
    await restartGatewayWithEmptyQueue();
    configureStaffPause(0);
    const handedOver = collectPausedMessages();
    vi.setSystemTime(startMs + 60_000);
    await enqueueUncompletedRow(staffReply, startMs);
    await withInbox(async () => {
      await waitForSettledRows();
    });
    expect(handedOver).toEqual([]);
  });

  it("delivers a guest message prepared under a pause to the agent when the pause is turned off while a staff message holds its chat", async () => {
    configureStaffPause(30);
    const handedOver: string[] = [];
    const staffClassificationStarted = Promise.withResolvers<void>();
    const staffClassification = Promise.withResolvers<undefined>();
    const registry = createEmptyPluginRegistry();
    addTestHook({
      registry,
      pluginId: "booking-identity",
      hookName: "paused_message",
      handler: (async (event: { messageId: string }) => {
        handedOver.push(event.messageId);
      }) as PluginHookRegistration["handler"],
    });
    addTestHook({
      registry,
      pluginId: "booking-identity",
      hookName: "staff_message",
      handler: (async (event: { messageId?: string }) => {
        if (event.messageId !== "staff-holding") {
          return undefined;
        }
        staffClassificationStarted.resolve();
        return staffClassification.promise;
      }) as PluginHookRegistration["handler"],
    });
    initializeGlobalHookRunner(registry);
    const guestDecisionSettled = Promise.withResolvers<void>();
    const runtime = getWhatsAppRuntime();
    const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = <T>(
      options: OpenAsyncKeyedStoreOptions,
    ) => {
      const store = runtime.state.openKeyedStore<T>(options);
      if (options.namespace !== "whatsapp.guest-decisions") {
        return store;
      }
      return {
        ...store,
        registerIfAbsent: async (key: string, value: T) => {
          const registered = await store.registerIfAbsent(key, value);
          guestDecisionSettled.resolve();
          return registered;
        },
      };
    };
    setWhatsAppRuntime({ ...runtime, state: { ...runtime.state, openKeyedStore } });
    await withLiveConfigInbox(async ({ onMessage, sock }) => {
      emitMessage(sock, chatMessage({ id: "staff-start", sentAtMs: Date.now(), fromMe: true }));
      await waitForInboundWorkDrained();
      emitMessage(sock, chatMessage({ id: "staff-holding", sentAtMs: Date.now(), fromMe: true }));
      await staffClassificationStarted.promise;
      emitMessage(sock, chatMessage({ id: "guest-prepared", sentAtMs: Date.now() }));
      await guestDecisionSettled.promise;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      configureStaffPause(0);
      staffClassification.resolve(undefined);
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+999"]);
    });
    expect(handedOver).toEqual(["staff-start"]);
  });

  it("hands nothing over when the store refuses the handover claim", async () => {
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    refuseStoreWrites("whatsapp.paused-message-handovers", { registerIfAbsent: storeFull });
    await withInbox(async ({ onMessage, sock }) => {
      emitMessage(sock, chatMessage({ id: "staff-claim", sentAtMs: Date.now(), fromMe: true }));
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "unclaimed");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
    expect(handedOver).toEqual([]);
  });

  it("keeps a guest message admitted at receipt admitted when its row is replayed after a staff pause started", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const guestNote = chatMessage({ id: "guest-admitted", sentAtMs: startMs });
    await withInbox(async ({ sock }) => {
      emitMessage(sock, guestNote);
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 60_000);
      emitMessage(
        sock,
        chatMessage({ id: "staff-later", sentAtMs: startMs + 60_000, fromMe: true }),
      );
      await waitForInboundWorkDrained();
    });

    await restartGatewayWithEmptyQueue();
    vi.setSystemTime(startMs + 2 * 60_000);
    await enqueueUncompletedRow(guestNote, startMs);
    const senders = await withInbox(async ({ onMessage }) => {
      await waitForSettledRows();
      return agentSenders(onMessage);
    });

    expect(senders).toEqual(["+999"]);
  });

  it("restores a pause that the pause store refused from the stored staff decision after a restart", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const allowPauseWrites = refuseStoreWrites("whatsapp.staff-pauses", {
      entries: async () => [],
      observe: async () => ({ value: undefined, comparison: "empty" }),
      compareAndApply: storeFull,
    });
    await withInbox(async ({ sock }) => {
      emitMessage(sock, chatMessage({ id: "staff-refused", sentAtMs: startMs, fromMe: true }));
      await waitForInboundWorkDrained();
    });

    await restartGatewayWithEmptyQueue();
    allowPauseWrites();
    vi.setSystemTime(startMs + 60_000);
    const senders = await withInbox(async ({ onMessage, sock }) => {
      emitGuestMessages(sock, "after-refused-pause");
      await waitForInboundWorkDrained();
      return agentSenders(onMessage);
    });

    expect(senders).toEqual(["+888"]);
  });

  it("holds the guest messages while the phone lookup of a staff message does not answer and pauses its chat once a retry finds it", async () => {
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    await withInbox(async ({ onMessage, sock }) => {
      const lookupStarted = Promise.withResolvers<void>();
      let lookupsAnswer = false;
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() => {
        lookupStarted.resolve();
        return lookupsAnswer ? Promise.resolve(guestJid) : new Promise(() => {});
      });
      const staffReply = chatMessage({
        id: "staff-unresolved",
        sentAtMs: Date.now(),
        fromMe: true,
        remoteJid: guestLid,
      });
      emitMessage(sock, staffReply);
      await lookupStarted.promise;
      emitGuestMessages(sock, "while-unresolved");
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const staffRowId = createWhatsAppDurableInboundMessageId(staffReply.key);
      await vi.waitFor(async () => {
        const unsettled = await queue.listUnsettled?.();
        expect(unsettled?.claims.some((claim) => claim.id === staffRowId)).toBe(false);
        expect(unsettled?.pending.some((row) => row.id === staffRowId && row.attempts === 0)).toBe(
          false,
        );
      }, STATE_SETTLE_TIMEOUT_MS);
      lookupsAnswer = true;
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
    expect(handedOver.toSorted()).toEqual(["staff-unresolved", `while-unresolved-${guestJid}`]);
  });

  it("answers the guests of every chat once 24 hours have passed since a staff message whose phone lookup never answers", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await withInbox(async ({ onMessage, sock }) => {
      const lookupStarted = Promise.withResolvers<void>();
      let lookupsAnswer = false;
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() => {
        lookupStarted.resolve();
        return lookupsAnswer ? Promise.resolve(guestJid) : new Promise(() => {});
      });
      emitMessage(
        sock,
        chatMessage({
          id: "staff-never-found",
          sentAtMs: startMs,
          fromMe: true,
          remoteJid: guestLid,
        }),
      );
      await lookupStarted.promise;
      vi.setSystemTime(startMs + 24 * 60 * 60_000);
      emitGuestMessages(sock, "after-lookup-window");
      await vi.waitFor(
        () => expect(agentSenders(onMessage)).toEqual(["+888", "+999"]),
        STATE_SETTLE_TIMEOUT_MS,
      );
      lookupsAnswer = true;
      await waitForSettledRows();
    });
  });

  it("holds the guest messages while the phone lookup of a staff message finds no number and pauses its chat once a retry finds it", async () => {
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    await withInbox(async ({ onMessage, sock }) => {
      let lookupsAnswer = false;
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async () =>
        lookupsAnswer ? guestJid : null,
      );
      const staffReply = chatMessage({
        id: "staff-without-number",
        sentAtMs: Date.now(),
        fromMe: true,
        remoteJid: guestLid,
      });
      emitMessage(sock, staffReply);
      await waitForStaffRowAttempt(staffReply);
      emitGuestMessages(sock, "while-without-number");
      lookupsAnswer = true;
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
    expect(handedOver.toSorted()).toEqual([
      "staff-without-number",
      `while-without-number-${guestJid}`,
    ]);
  });

  it("pauses the chat of a staff LID message from its phone JID while the phone lookup does not answer", async () => {
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    await withInbox(async ({ onMessage, sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() => new Promise(() => {}));
      emitMessage(
        sock,
        chatMessage({
          id: "staff-with-phone-jid",
          sentAtMs: Date.now(),
          fromMe: true,
          remoteJid: guestLid,
          remoteJidAlt: replyJid,
        }),
      );
      await waitForSettledRows();
      emitMessage(sock, chatMessage({ id: "guest-of-phone-jid", remoteJid: replyJid }));
      emitMessage(
        sock,
        chatMessage({ id: "guest-of-other-chat", remoteJid: "888@s.whatsapp.net" }),
      );
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
    expect(handedOver.toSorted()).toEqual(["guest-of-phone-jid", "staff-with-phone-jid"]);
  });

  it("holds the guest messages on a new socket while a staff message of the closed socket has no chat", async () => {
    configureStaffPause(30);
    const staffReply = chatMessage({
      id: "staff-before-reconnect",
      sentAtMs: Date.now(),
      fromMe: true,
      remoteJid: guestLid,
    });
    await withInbox(async ({ sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() => new Promise(() => {}));
      emitMessage(sock, staffReply);
      await waitForStaffRowAttempt(staffReply);
    });
    await withInbox(async ({ onMessage, sock }) => {
      let lookupsAnswer = false;
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() =>
        lookupsAnswer ? Promise.resolve(guestJid) : new Promise(() => {}),
      );
      emitGuestMessages(sock, "after-reconnect");
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const guestRowIds = [guestJid, "888@s.whatsapp.net"].map((remoteJid) =>
        createWhatsAppDurableInboundMessageId({ remoteJid, id: `after-reconnect-${remoteJid}` }),
      );
      await vi.waitFor(async () => {
        const unsettled = await queue.listUnsettled?.();
        const retriedRowIds = unsettled?.pending
          .filter((row) => row.attempts > 0)
          .map((row) => row.id);
        expect(guestRowIds.map((id) => retriedRowIds?.includes(id))).toEqual([true, true]);
      }, STATE_SETTLE_TIMEOUT_MS);
      expect(onMessage).not.toHaveBeenCalled();
      lookupsAnswer = true;
      await waitForSettledRows();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("keeps a staff message with a hung phone lookup in its first attempt while the staff pause is off", async () => {
    configureStaffPause(0);
    await withInbox(async ({ sock }) => {
      const pendingLookups: Array<(jid: string) => void> = [];
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            pendingLookups.push(resolve);
          }),
      );
      const staffReply = chatMessage({
        id: "staff-pause-off",
        sentAtMs: Date.now(),
        fromMe: true,
        remoteJid: guestLid,
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        emitMessage(sock, staffReply);
        await vi.waitFor(
          () => expect(sock.signalRepository.lidMapping.getPNForLID).toHaveBeenCalledTimes(2),
          STATE_SETTLE_TIMEOUT_MS,
        );
        await vi.advanceTimersByTimeAsync(PAST_CHAT_LOOKUP_WAIT_MS);
        const unsettled =
          await createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID).listUnsettled?.();

        expect(unsettled?.claims.map((claim) => claim.id)).toEqual([
          createWhatsAppDurableInboundMessageId(staffReply.key),
        ]);
      } finally {
        for (const answerLookup of pendingLookups) {
          answerLookup(guestJid);
        }
        vi.useRealTimers();
      }
      await waitForSettledRows();
    });
  });

  it("logs only the error name and sends no read receipt when a redelivered message fails normalization", async () => {
    const log = await captureLog();
    try {
      await withLiveConfigInbox(async ({ sock }) => {
        const guestMessage = chatMessage({ id: "redelivered-fails" });
        emitMessage(sock, guestMessage);
        await waitForSettledRows();
        sock.readMessages.mockClear();
        mockLoadConfig.mockImplementation(() => {
          throw new Error("config of +441134960999 is unreadable");
        });
        emitMessage(sock, guestMessage);
        await vi.waitFor(async () => {
          expect((await log.lines()).filter((line) => line.includes(REDELIVERY_WARNING))).toEqual([
            expect.stringContaining('"error":"Error"'),
          ]);
        }, STATE_SETTLE_TIMEOUT_MS);
        await waitForInboundWorkDrained();

        expect(readReceiptIds(sock)).toEqual([]);
      });
    } finally {
      await log.remove();
    }
  });

  it("skips the read receipt of a redelivered guest message without a warning while a staff message has no chat", async () => {
    configureStaffPause(0);
    const log = await captureLog();
    try {
      await withLiveConfigInbox(async ({ sock }) => {
        const undecidedGuest = chatMessage({ id: "guest-without-decision" });
        emitMessage(sock, undecidedGuest);
        await waitForSettledRows();
        configureStaffPause(30);
        const decidedGuest = chatMessage({
          id: "guest-with-decision",
          remoteJid: "888@s.whatsapp.net",
        });
        emitMessage(sock, decidedGuest);
        await waitForSettledRows();
        let lookupsAnswer = false;
        sock.signalRepository.lidMapping.getPNForLID.mockImplementation(() =>
          lookupsAnswer ? Promise.resolve(guestJid) : new Promise(() => {}),
        );
        const staffReply = chatMessage({
          id: "staff-without-chat",
          sentAtMs: Date.now(),
          fromMe: true,
          remoteJid: guestLid,
        });
        emitMessage(sock, staffReply);
        await waitForStaffRowAttempt(staffReply);
        sock.readMessages.mockClear();
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: [undecidedGuest, decidedGuest],
        });
        await vi.waitFor(
          () => expect(readReceiptIds(sock)).toEqual(["guest-with-decision"]),
          STATE_SETTLE_TIMEOUT_MS,
        );
        lookupsAnswer = true;
        await waitForSettledRows();

        expect((await log.lines()).filter((line) => line.includes(REDELIVERY_WARNING))).toEqual([]);
      });
    } finally {
      await log.remove();
    }
  });

  it("logs the staff pause decisions without the account id", async () => {
    configureStaffPause(30);
    const log = await captureLog();
    try {
      await withInbox(async ({ sock }) => {
        emitMessage(
          sock,
          chatMessage({
            id: "staff-logged",
            sentAtMs: Date.now(),
            fromMe: true,
            remoteJid: replyJid,
          }),
        );
        await waitForSettledRows();
        emitMessage(sock, chatMessage({ id: "guest-logged", remoteJid: replyJid }));
        await waitForSettledRows();
      });
      const staffLines = (await log.lines()).filter((line) =>
        /staff (message|pause active): /.test(line),
      );

      expect(
        staffLines.map((line) => /staff (message|pause active): chat=\*\*\*999 /.test(line)),
      ).toEqual([true, true]);
    } finally {
      await log.remove();
    }
  });

  it("recognizes an own send whose echo arrives before the send answers", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const handedOver = collectPausedMessages();
    await withInbox(async ({ listener, onMessage, sock }) => {
      let answerSend: (result: unknown) => void = () => {};
      let replyId = "";
      sock.sendMessage.mockImplementationOnce(
        (_jid: string, _content: unknown, options: { messageId: string }) => {
          replyId = options.messageId;
          emitMessage(
            sock,
            chatMessage({ id: replyId, sentAtMs: startMs, fromMe: true, remoteJid: replyJid }),
          );
          return new Promise((resolve) => {
            answerSend = resolve;
          });
        },
      );
      const sent = listener.sendMessage(replyJid, "your table is ready");
      await vi.waitFor(() => expect(replyId).not.toBe(""), STATE_SETTLE_TIMEOUT_MS);
      await waitForInboundWorkDrained();
      answerSend({ key: { id: replyId } });
      await sent;
      emitGuestMessages(sock, "after-early-echo");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
    expect(handedOver).toEqual([]);
  });

  it.each([
    { name: "writes and reads gateway send records while the staff pause is on", minutes: 30 },
    { name: "writes and reads no gateway send record while the staff pause is off", minutes: 0 },
  ])("$name", async ({ minutes }) => {
    configureStaffPause(minutes);
    const openedStores = recordOpenedStores();
    await withInbox(async ({ listener, sock }) => {
      const [replyId] = answerSendsWithRequestedId(sock);
      await listener.sendMessage(replyJid, "your table is ready");
      resetWebInboundDedupeForTests();
      emitMessage(
        sock,
        chatMessage({ id: replyId ?? "", sentAtMs: Date.now(), fromMe: true, remoteJid: replyJid }),
      );
      await waitForInboundWorkDrained();
    });

    expect(openedStores.includes("whatsapp.outbound-messages")).toBe(minutes > 0);
  });
});
