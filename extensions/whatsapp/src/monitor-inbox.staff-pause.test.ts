import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  type PluginHookRegistration,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeWhatsAppDurableInboundMessage } from "./inbound/durable-payload.js";
import {
  createWhatsAppDurableInboundMessageId,
  createWhatsAppDurableInboundQueue,
} from "./inbound/durable-receive.js";
import {
  buildNotifyMessageUpsert,
  createAllowListConfig,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_MESSAGES_CFG,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  nowSeconds,
  openInboxMonitor,
  resetWebInboundDedupeForTests,
  waitForInboundWorkDrained,
  waitForMessageCalls,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppRuntime, setWhatsAppRuntime } from "./runtime.js";

describe("web monitor inbox", () => {
  installWebMonitorInboxUnitTestHooks();

  it("skips the agent for a direct chat after a staff message from the phone", async () => {
    configureStaffPause(30);

    const senders = await sendFromPhoneThenGuestMessages("staff-1", nowSeconds());

    expect(senders).toEqual(["+888"]);
  });

  it("keeps the agent active after a staff message when the staff pause is not configured", async () => {
    mockLoadConfig.mockReturnValue(createAllowListConfig(["*"]));

    const senders = await sendFromPhoneThenGuestMessages("staff-off-1", nowSeconds());

    expect(senders).toEqual(["+888", "+999"]);
  });
});

function configureStaffPause(minutes: number) {
  mockLoadConfig.mockReturnValue({
    channels: { whatsapp: { allowFrom: ["*"], staffPause: { minutes } } },
    messages: DEFAULT_MESSAGES_CFG,
  });
}

function registerStaffMessageHandler(handler: (...args: unknown[]) => unknown, timeoutMs?: number) {
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "booking-identity",
    hookName: "staff_message",
    handler: handler as PluginHookRegistration["handler"],
    timeoutMs,
  });
  initializeGlobalHookRunner(registry);
}

type InboxSocket = Awaited<ReturnType<typeof openInboxMonitor>>["sock"];

function emitFromPhone(
  sock: InboxSocket,
  fromMeId: string,
  fromMeTimestamp: number | undefined,
  laterMessagesOfUpsert: unknown[] = [],
) {
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: fromMeId, fromMe: true, remoteJid: "999@s.whatsapp.net" },
        message: { conversation: "your booking is confirmed" },
        messageTimestamp: fromMeTimestamp,
      },
      ...laterMessagesOfUpsert,
    ],
  });
}

function emitGuestMessages(sock: InboxSocket, idPrefix: string) {
  sock.ev.emit(
    "messages.upsert",
    buildNotifyMessageUpsert({
      id: `${idPrefix}-guest`,
      remoteJid: "999@s.whatsapp.net",
      text: "thanks",
      timestamp: nowSeconds(),
    }),
  );
  sock.ev.emit(
    "messages.upsert",
    buildNotifyMessageUpsert({
      id: `${idPrefix}-other`,
      remoteJid: "888@s.whatsapp.net",
      text: "message in another chat",
      timestamp: nowSeconds(),
    }),
  );
}

function guestMessage(id: string, remoteJid: string) {
  return buildNotifyMessageUpsert({ id, remoteJid, text: "thanks", timestamp: nowSeconds() })
    .messages;
}

function createHeldStaffMessageHandler() {
  let release: (result: { ownSend: boolean }) => void = () => {};
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const handler = () =>
    new Promise<{ ownSend: boolean }>((resolve) => {
      release = resolve;
      markStarted();
    });
  return { handler, started, release: (result: { ownSend: boolean }) => release(result) };
}

function agentSenders(onMessage: ReturnType<typeof vi.fn>) {
  return onMessage.mock.calls
    .map(([message]) => (message as { platform: { senderE164: string } }).platform.senderE164)
    .toSorted();
}

async function withInbox<T>(
  run: (inbox: Awaited<ReturnType<typeof openInboxMonitor>>) => Promise<T>,
): Promise<T> {
  const inbox = await openInboxMonitor();
  try {
    return await run(inbox);
  } finally {
    await inbox.listener.close();
  }
}

function freezeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const startMs = Date.UTC(2026, 10, 21, 15, 0, 0);
  vi.setSystemTime(startMs);
  return startMs;
}

function holdStaffMessages(pauseMinutes: number) {
  configureStaffPause(pauseMinutes);
  const held = createHeldStaffMessageHandler();
  registerStaffMessageHandler(held.handler);
  return held;
}

async function sendFromPhoneThenGuestMessages(
  fromMeId: string,
  fromMeTimestamp: number,
  deliveries = 1,
) {
  return withInbox(async ({ onMessage, sock }) => {
    for (let delivery = 0; delivery < deliveries; delivery += 1) {
      emitFromPhone(sock, fromMeId, fromMeTimestamp);
      await waitForInboundWorkDrained();
    }
    emitGuestMessages(sock, fromMeId);
    await waitForInboundWorkDrained();
    return agentSenders(onMessage);
  });
}

describe("staff_message hook before the WhatsApp staff pause", () => {
  installWebMonitorInboxUnitTestHooks();

  afterEach(() => {
    resetGlobalHookRunner();
  });

  it("starts no staff pause when a plugin claims the fromMe message as its own send", async () => {
    configureStaffPause(30);
    const handler = vi.fn(async () => ({ ownSend: true }));
    registerStaffMessageHandler(handler);
    const sentAtSeconds = nowSeconds();

    const senders = await sendFromPhoneThenGuestMessages("template-1", sentAtSeconds);

    expect(senders).toEqual(["+888", "+999"]);
    expect(handler).toHaveBeenCalledWith(
      {
        channel: "whatsapp",
        accountId: "default",
        conversationId: "+999",
        messageId: "template-1",
        timestampMs: sentAtSeconds * 1000,
      },
      { channelId: "whatsapp", accountId: "default", conversationId: "+999" },
    );
  });

  it.each<{ name: string; handler: () => Promise<unknown>; timeoutMs?: number }>([
    { name: "answers ownSend false", handler: async () => ({ ownSend: false }) },
    { name: "answers nothing", handler: async () => undefined },
    {
      name: "throws",
      handler: async () => {
        throw new Error("api-service unreachable");
      },
    },
    { name: "times out", handler: () => new Promise(() => {}), timeoutMs: 5 },
  ])("starts the staff pause when the plugin $name", async ({ handler, timeoutMs }) => {
    configureStaffPause(30);
    registerStaffMessageHandler(handler, timeoutMs);

    const senders = await sendFromPhoneThenGuestMessages("staff-reply-1", nowSeconds());

    expect(senders).toEqual(["+888"]);
  });

  it("does not ask plugins when the staff pause is off", async () => {
    configureStaffPause(0);
    const handler = vi.fn(async () => ({ ownSend: true }));
    registerStaffMessageHandler(handler);

    const senders = await sendFromPhoneThenGuestMessages("staff-reply-off", nowSeconds());

    expect(senders).toEqual(["+888", "+999"]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not ask plugins about a fromMe message older than the staff pause", async () => {
    configureStaffPause(30);
    const handler = vi.fn(async () => ({ ownSend: true }));
    registerStaffMessageHandler(handler);

    const senders = await sendFromPhoneThenGuestMessages("staff-reply-old", nowSeconds() - 31 * 60);

    expect(senders).toEqual(["+888", "+999"]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps a claimed own send when the same message is delivered again", async () => {
    configureStaffPause(30);
    const handler = vi
      .fn()
      .mockResolvedValueOnce({ ownSend: true })
      .mockResolvedValue({ ownSend: false });
    registerStaffMessageHandler(handler);

    const senders = await sendFromPhoneThenGuestMessages("template-redelivered", nowSeconds(), 2);

    expect(senders).toEqual(["+888", "+999"]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("pauses a guest message that arrives while plugins still classify the staff message", async () => {
    const held = holdStaffMessages(30);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-slow", nowSeconds());
      await held.started;
      emitGuestMessages(sock, "staff-reply-slow");
      await waitForMessageCalls(onMessage, 1);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("pauses a guest message until every pending staff message of the chat is classified", async () => {
    configureStaffPause(30);
    let staffMessageCalls = 0;
    let releaseFirstStaffMessage: (result: { ownSend: boolean }) => void = () => {};
    let markBothAsked: () => void = () => {};
    const bothAsked = new Promise<void>((resolve) => {
      markBothAsked = resolve;
    });
    registerStaffMessageHandler(
      () =>
        new Promise((resolve) => {
          staffMessageCalls += 1;
          if (staffMessageCalls === 1) {
            releaseFirstStaffMessage = resolve;
          } else {
            resolve({ ownSend: true });
            markBothAsked();
          }
        }),
    );
    const { onMessage, listener, sock } = await openInboxMonitor();

    try {
      emitFromPhone(sock, "staff-reply-first", nowSeconds());
      emitFromPhone(sock, "template-second", nowSeconds());
      await bothAsked;
      emitGuestMessages(sock, "staff-reply-first");
      await waitForMessageCalls(onMessage, 1);
      releaseFirstStaffMessage({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    } finally {
      await listener.close();
    }
  });

  it("lets a guest message through that arrives while plugins classify a staff message they then claim", async () => {
    const held = holdStaffMessages(30);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "template-slow", nowSeconds());
      await held.started;
      emitGuestMessages(sock, "template-slow");
      await waitForMessageCalls(onMessage, 1);
      held.release({ ownSend: true });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
  });

  it("pauses a held guest message received before the pending pause ends, even after it ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startMs = Date.UTC(2026, 10, 21, 15, 0, 0);
    vi.setSystemTime(startMs);
    configureStaffPause(1);
    const held = createHeldStaffMessageHandler();
    registerStaffMessageHandler(held.handler);
    const { onMessage, listener, sock } = await openInboxMonitor();

    try {
      emitFromPhone(sock, "staff-reply-near-expiry", startMs / 1000 - 58);
      await held.started;
      emitGuestMessages(sock, "staff-reply-near-expiry");
      await waitForMessageCalls(onMessage, 1);
      vi.setSystemTime(startMs + 5_000);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    } finally {
      await listener.close();
    }
  });

  it("lets a guest message through that is received after the pending pause ended", async () => {
    const startMs = freezeClock();
    const held = holdStaffMessages(1);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-expired", startMs / 1000 - 58);
      await held.started;
      vi.setSystemTime(startMs + 5_000);
      emitGuestMessages(sock, "staff-reply-expired");
      await waitForMessageCalls(onMessage, 1);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
  });

  it("pauses a guest message of the same upsert as a staff message whose classification ends after the pause", async () => {
    const startMs = freezeClock();
    const held = holdStaffMessages(1);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-batch", startMs / 1000 - 58, [
        ...guestMessage("guest-batch", "999@s.whatsapp.net"),
        ...guestMessage("other-batch", "888@s.whatsapp.net"),
      ]);
      await held.started;
      vi.setSystemTime(startMs + 5_000);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("records the pause of a staff message whose classification starts after the pause end", async () => {
    const startMs = freezeClock();
    configureStaffPause(1);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-late-start", startMs / 1000 - 58, [
        ...guestMessage("guest-late-start", "999@s.whatsapp.net"),
        ...guestMessage("other-late-start", "888@s.whatsapp.net"),
      ]);
      vi.setSystemTime(startMs + 5_000);
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("pauses a guest message that an existing pause covers while plugins classify a later staff message they then claim", async () => {
    const startMs = freezeClock();
    configureStaffPause(1);
    const held = createHeldStaffMessageHandler();
    registerStaffMessageHandler(
      vi.fn().mockResolvedValueOnce({ ownSend: false }).mockImplementationOnce(held.handler),
    );
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-earlier", startMs / 1000 - 58);
      await waitForInboundWorkDrained();
      emitFromPhone(sock, "template-later", startMs / 1000);
      await held.started;
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          ...guestMessage("guest-covered", "999@s.whatsapp.net"),
          ...guestMessage("other-after-covered", "888@s.whatsapp.net"),
        ],
      });
      await waitForMessageCalls(onMessage, 1);
      vi.setSystemTime(startMs + 5_000);
      held.release({ ownSend: true });
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888"]);
    });
  });

  it("keeps a claimed own send on redelivery when no plugin handles staff messages any more", async () => {
    configureStaffPause(30);
    registerStaffMessageHandler(async () => ({ ownSend: true }));
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "template-unregistered", nowSeconds());
      await waitForInboundWorkDrained();
      resetGlobalHookRunner();
      emitFromPhone(sock, "template-unregistered", nowSeconds());
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "template-unregistered");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    });
  });

  it("counts the pause of a replayed staff message without a timestamp from its stored receipt time", async () => {
    const startMs = freezeClock();
    const held = holdStaffMessages(1);
    const key = { id: "staff-reply-replayed", fromMe: true, remoteJid: "999@s.whatsapp.net" };
    const message = serializeWhatsAppDurableInboundMessage({
      key,
      message: { conversation: "your table is ready" },
    });
    await createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID).enqueue(
      createWhatsAppDurableInboundMessageId(key),
      { message, receivedAt: startMs - 30_000 },
      { laneKey: key.remoteJid },
    );
    await withInbox(async ({ onMessage, sock }) => {
      await held.started;
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 20_000);
      emitGuestMessages(sock, "staff-reply-replayed-early");
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 40_000);
      emitGuestMessages(sock, "staff-reply-replayed");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+888", "+999"]);
    });
  });

  it("counts the pause from the receipt time when the staff message timestamp is later", async () => {
    const startMs = freezeClock();
    configureStaffPause(1);
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-reply-future", startMs / 1000 + 30);
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 50_000);
      emitGuestMessages(sock, "staff-reply-future-early");
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 70_000);
      emitGuestMessages(sock, "staff-reply-future");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+888", "+999"]);
    });
  });

  it("does not extend the staff pause by the time the plugin takes to answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startMs = Date.UTC(2026, 10, 21, 15, 0, 0);
    vi.setSystemTime(startMs);
    configureStaffPause(1);
    const held = createHeldStaffMessageHandler();
    registerStaffMessageHandler(held.handler);
    const { onMessage, listener, sock } = await openInboxMonitor();

    try {
      emitFromPhone(sock, "staff-reply-no-timestamp", undefined);
      await held.started;
      vi.setSystemTime(startMs + 5_000);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 62_000);
      emitGuestMessages(sock, "staff-reply-no-timestamp");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
    } finally {
      await listener.close();
    }
  });

  it("asks plugins once for concurrent deliveries of the same staff message", async () => {
    configureStaffPause(30);
    const held = createHeldStaffMessageHandler();
    const handler = vi
      .fn()
      .mockImplementationOnce(held.handler)
      .mockResolvedValue({ ownSend: false });
    registerStaffMessageHandler(handler);
    const { onMessage, listener, sock } = await openInboxMonitor();
    sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");

    try {
      emitFromPhone(sock, "staff-reply-repeated", nowSeconds());
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: { id: "staff-reply-repeated", fromMe: true, remoteJid: "777@lid" },
            message: { conversation: "your booking is confirmed" },
            messageTimestamp: nowSeconds(),
          },
        ],
      });
      await held.started;
      emitGuestMessages(sock, "staff-reply-repeated");
      await waitForMessageCalls(onMessage, 1);
      held.release({ ownSend: false });
      await waitForInboundWorkDrained();

      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await listener.close();
    }
  });
});

describe("WhatsApp staff pause across a gateway restart", () => {
  installWebMonitorInboxUnitTestHooks();

  const pauseStoreOptions = {
    namespace: "whatsapp.staff-pauses",
    maxEntries: 10_000,
    overflowPolicy: "reject-new" as const,
  };
  const openPauseStore = vi.fn();
  const openedNamespaces: string[] = [];

  const openStateStore: PluginRuntime["state"]["openKeyedStore"] = (options) => {
    openedNamespaces.push(options.namespace);
    if (options.namespace === pauseStoreOptions.namespace) {
      openPauseStore();
    }
    return createPluginStateKeyedStoreForTests("whatsapp", {
      ...options,
      env: { ...process.env, OPENCLAW_STATE_DIR: getWhatsAppRuntime().state.resolveStateDir() },
    });
  };

  beforeEach(() => {
    openPauseStore.mockReset();
    openedNamespaces.length = 0;
    const runtime = getWhatsAppRuntime();
    setWhatsAppRuntime({
      ...runtime,
      state: { ...runtime.state, openKeyedStore: openStateStore },
    });
  });

  async function restartGateway() {
    (await import("./inbound/staff-pause.js")).resetStaffPauses();
  }

  async function sendStaffMessage(id: string, sentAtMs: number) {
    await withInbox(async ({ sock }) => {
      emitFromPhone(sock, id, sentAtMs / 1000);
      await waitForInboundWorkDrained();
    });
  }

  async function sendersAnsweredAt(nowMs: number, idPrefix: string) {
    vi.setSystemTime(nowMs);
    return withInbox(async ({ onMessage, sock }) => {
      emitGuestMessages(sock, idPrefix);
      await waitForInboundWorkDrained();
      return agentSenders(onMessage);
    });
  }

  it("holds guest messages until the original end of the pause, also after a staff message with a shorter configured pause", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await sendStaffMessage("staff-before-restart", startMs);

    await restartGateway();
    configureStaffPause(5);
    vi.setSystemTime(startMs + 60_000);
    await sendStaffMessage("staff-after-restart", startMs + 60_000);

    expect(await sendersAnsweredAt(startMs + 30 * 60_000 - 1_000, "before-end")).toEqual(["+888"]);
    expect(await sendersAnsweredAt(startMs + 30 * 60_000, "after-end")).toEqual(["+888", "+999"]);
  });

  it("answers guests and decides staff messages without opening any state store when the pause is off after the restart", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await sendStaffMessage("staff-before-off", startMs);
    const opensWhileOn = openedNamespaces.length;

    await restartGateway();
    configureStaffPause(0);
    await sendStaffMessage("staff-while-off", startMs);

    expect(await sendersAnsweredAt(startMs + 60_000, "while-off")).toEqual(["+888", "+999"]);
    expect(openedNamespaces.slice(0, opensWhileOn)).toContain("whatsapp.staff-pauses");
    expect(openedNamespaces.slice(opensWhileOn)).toEqual([]);
  });

  it("restores the pause from the stored staff decision while the pause store fails, and reads the pause store again for the next message", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await sendStaffMessage("staff-before-read-failure", startMs);

    await restartGateway();
    openPauseStore.mockImplementation(() => {
      throw new Error("state database is locked");
    });
    const sendersDuringFailure = await sendersAnsweredAt(startMs + 60_000, "read-failed");
    openPauseStore.mockReset();
    const sendersAfterFailure = await sendersAnsweredAt(startMs + 120_000, "read-again");

    expect(sendersDuringFailure).toEqual(["+888"]);
    expect(sendersAfterFailure).toEqual(["+888"]);
    expect(openPauseStore).toHaveBeenCalled();
  });

  it("stores a hashed chat and the pause end, and expires the row at the pause end", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await sendStaffMessage("staff-stored", startMs - 10 * 60_000);

    const rows = await openStateStore<number>(pauseStoreOptions).entries();

    expect(
      rows.map(({ key, value, createdAt, expiresAt = Number.NaN }) => ({
        key,
        value,
        ttlMs: expiresAt - createdAt,
      })),
    ).toEqual([
      {
        key: "49cf7e05dbd79c0330c7842cb14c467fc734f8e6bc33645eb74836e4c9ee5015",
        value: startMs + 20 * 60_000,
        ttlMs: 20 * 60_000,
      },
    ]);
  });
});

describe("paused_message hook during the WhatsApp staff pause", () => {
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

  type HookHandler = (...args: unknown[]) => unknown;

  function registerHooks(handlers: { paused_message?: HookHandler; staff_message?: HookHandler }) {
    const registry = createEmptyPluginRegistry();
    for (const [hookName, handler] of Object.entries(handlers)) {
      addTestHook({
        registry,
        pluginId: "booking-identity",
        hookName: hookName as PluginHookRegistration["hookName"],
        handler: handler as PluginHookRegistration["handler"],
      });
    }
    initializeGlobalHookRunner(registry);
  }

  function collectPausedMessages(staffMessage?: HookHandler) {
    const events: Array<Record<string, unknown>> = [];
    registerHooks({
      paused_message: async (event) => {
        events.push(event as Record<string, unknown>);
      },
      ...(staffMessage ? { staff_message: staffMessage } : {}),
    });
    return events;
  }

  function emitMessages(
    sock: InboxSocket,
    messages: Array<{
      id: string;
      message: Record<string, unknown>;
      sentAtMs: number;
      fromMe?: boolean;
      remoteJid?: string;
      participant?: string;
    }>,
    type: "notify" | "append" = "notify",
  ) {
    sock.ev.emit("messages.upsert", {
      type,
      messages: messages.map(
        ({
          id,
          message,
          sentAtMs,
          fromMe = false,
          remoteJid = "999@s.whatsapp.net",
          participant,
        }) => ({
          key: { id, fromMe, remoteJid, participant },
          message,
          messageTimestamp: sentAtMs / 1000,
        }),
      ),
    });
    return waitForInboundWorkDrained();
  }

  const text = (conversation: string) => ({ conversation });

  it("hands over the text or the media kind of each guest message that the pause holds", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const contexts: unknown[] = [];
    const events: unknown[] = [];
    registerHooks({
      paused_message: async (event, ctx) => {
        events.push(event);
        contexts.push(ctx);
      },
    });
    await withInbox(async ({ sock, onMessage }) => {
      const answeredMessages: Array<[{ platform: { chatJid: string } }]> = onMessage.mock.calls;
      const readKeys: Array<[Array<{ remoteJid: string }>]> = sock.readMessages.mock.calls;
      emitFromPhone(sock, "staff-start", startMs / 1000);
      await waitForInboundWorkDrained();
      events.length = 0;
      contexts.length = 0;

      await emitMessages(sock, [
        { id: "guest-text", message: text(" mersi "), sentAtMs: startMs - 2_000 },
        {
          id: "guest-caption",
          message: { imageMessage: { caption: "our table" } },
          sentAtMs: startMs,
        },
        { id: "guest-voice", message: { audioMessage: {} }, sentAtMs: startMs },
        {
          id: "guest-location",
          message: { locationMessage: { degreesLatitude: 51.5, degreesLongitude: -0.25 } },
          sentAtMs: startMs,
        },
        {
          id: "guest-choice-without-text",
          message: { buttonsResponseMessage: {} },
          sentAtMs: startMs,
        },
        {
          id: "guest-reaction",
          message: {
            reactionMessage: { text: "\u{1F44D}", key: { id: "staff-start", fromMe: true } },
          },
          sentAtMs: startMs,
        },
        {
          id: "guest-in-group",
          message: text("group message"),
          sentAtMs: startMs,
          remoteJid: "120363@g.us",
          participant: "999@s.whatsapp.net",
        },
        {
          id: "guest-of-other-chat",
          message: text("other chat"),
          sentAtMs: startMs,
          remoteJid: "888@s.whatsapp.net",
        },
      ]);
      await emitMessages(
        sock,
        [{ id: "guest-stale-append", message: text("old"), sentAtMs: startMs - 300_000 }],
        "append",
      );

      const guest = {
        channel: "whatsapp",
        accountId: "default",
        conversationId: "+999",
        direction: "guest",
      };
      expect(events).toEqual([
        { ...guest, messageId: "guest-text", timestampMs: startMs - 2_000, content: "mersi" },
        { ...guest, messageId: "guest-caption", timestampMs: startMs, content: "our table" },
        { ...guest, messageId: "guest-voice", timestampMs: startMs, mediaKind: "audio" },
        {
          ...guest,
          messageId: "guest-location",
          timestampMs: startMs,
          content: "\u{1F4CD} 51.500000, -0.250000",
        },
      ]);
      expect(contexts[0]).toEqual({
        channelId: "whatsapp",
        accountId: "default",
        conversationId: "+999",
      });
      const answeredAndReadChats = ["120363@g.us", "888@s.whatsapp.net"];
      expect(answeredMessages.map(([message]) => message.platform.chatJid).toSorted()).toEqual(
        answeredAndReadChats,
      );
      expect(readKeys.flatMap(([keys]) => keys.map((key) => key.remoteJid)).toSorted()).toEqual(
        answeredAndReadChats,
      );
    });
  });

  it("hands over staff messages that no plugin claims, also when they only extend the pause", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const claimOfTwin = Promise.withResolvers<void>();
    const events = collectPausedMessages(async (event) => {
      const { messageId } = event as { messageId: string };
      if (messageId === "own-twin") {
        await claimOfTwin.promise;
      }
      return { ownSend: messageId.startsWith("own-") };
    });
    await withInbox(async ({ onMessage, sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");
      const fromPhone = (id: string, sentAtMs: number) => ({
        id,
        message: text(`from phone ${id}`),
        sentAtMs,
        fromMe: true,
      });
      const overLid = { remoteJid: "777@lid" };
      await emitMessages(sock, [fromPhone("own-template", startMs)]);
      await emitMessages(sock, [{ ...fromPhone("own-template", startMs), ...overLid }]);
      void emitMessages(sock, [fromPhone("own-twin", startMs)]);
      void emitMessages(sock, [{ ...fromPhone("own-twin", startMs), ...overLid }]);
      emitGuestMessages(sock, "own-twin");
      await waitForMessageCalls(onMessage, 1);
      claimOfTwin.resolve();
      await waitForInboundWorkDrained();
      await emitMessages(sock, [fromPhone("staff-too-old", startMs - 30 * 60_000)]);
      await emitMessages(sock, [fromPhone("staff-stale-append", startMs - 5 * 60_000)], "append");
      await emitMessages(sock, [fromPhone("staff-reply", startMs)]);

      const staff = {
        channel: "whatsapp",
        accountId: "default",
        conversationId: "+999",
        direction: "staff",
      };
      expect(events).toEqual([
        {
          ...staff,
          messageId: "staff-stale-append",
          timestampMs: startMs - 5 * 60_000,
          content: "from phone staff-stale-append",
        },
        {
          ...staff,
          messageId: "staff-reply",
          timestampMs: startMs,
          content: "from phone staff-reply",
        },
      ]);
    });
  });

  it("hands over a staff message when no plugin handles staff_message and takes the receipt time without a platform time", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const events = collectPausedMessages();
    await withInbox(async ({ sock }) => {
      emitFromPhone(sock, "staff-without-time", undefined);
      await waitForInboundWorkDrained();

      expect(events).toMatchObject([
        { direction: "staff", messageId: "staff-without-time", timestampMs: startMs },
      ]);
    });
  });

  it.each([
    {
      name: "only the staff message when access control refuses the guest",
      whatsapp: { dmPolicy: "allowlist", allowFrom: ["+888"] },
      minutes: 30,
      directions: ["staff"],
      senders: [],
    },
    {
      name: "both messages when access control admits the guest",
      whatsapp: { dmPolicy: "allowlist", allowFrom: ["+888", "+999"] },
      minutes: 30,
      directions: ["staff", "guest"],
      senders: [],
    },
    {
      name: "nothing when the staff pause is off",
      whatsapp: { allowFrom: ["*"] },
      minutes: 0,
      directions: [],
      senders: ["+999"],
    },
  ])("hands over $name", async ({ whatsapp, minutes, directions, senders }) => {
    const startMs = freezeClock();
    mockLoadConfig.mockReturnValue({
      channels: { whatsapp: { ...whatsapp, staffPause: { minutes } } },
      messages: DEFAULT_MESSAGES_CFG,
    });
    const events = collectPausedMessages();
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-access", startMs / 1000);
      await waitForInboundWorkDrained();
      await emitMessages(sock, [{ id: "guest-access", message: text("hello"), sentAtMs: startMs }]);

      expect(events.map((event) => event.direction)).toEqual(directions);
      expect(agentSenders(onMessage)).toEqual(senders);
    });
  });

  it("does not count a message as handed over when no plugin could take it or it was a stale append", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    registerHooks({ staff_message: async () => undefined });
    await withInbox(async ({ sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");
      const early = { id: "guest-early", message: text("early"), sentAtMs: startMs };
      const stale = { id: "guest-stale", message: text("stale"), sentAtMs: startMs - 300_000 };
      emitFromPhone(sock, "staff-first", startMs / 1000);
      await waitForInboundWorkDrained();
      await emitMessages(sock, [early]);
      const events = collectPausedMessages();
      await emitMessages(sock, [stale], "append");
      for (const message of [early, stale]) {
        await emitMessages(sock, [{ ...message, remoteJid: "777@lid" }]);
      }

      expect(events.map((event) => event.messageId)).toEqual(["guest-early", "guest-stale"]);
    });
  });

  it("starts no new pause when WhatsApp delivers a completed staff message without a timestamp again after the pause ended", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const events = collectPausedMessages();
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-without-time-again", undefined);
      await waitForInboundWorkDrained();
      vi.setSystemTime(startMs + 31 * 60_000);
      emitFromPhone(sock, "staff-without-time-again", undefined);
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "after-redelivery");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+999"]);
      expect(events.map((event) => event.messageId)).toEqual(["staff-without-time-again"]);
    });
  });

  it("still marks an own group message as read when WhatsApp delivers it again", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    await withInbox(async ({ sock }) => {
      const ownGroupNote = {
        id: "own-group-note",
        message: text("table for the team"),
        sentAtMs: startMs,
        fromMe: true,
        remoteJid: "120363@g.us",
        participant: "888@s.whatsapp.net",
      };
      const readIds: Array<[Array<{ id: string }>]> = sock.readMessages.mock.calls;
      await emitMessages(sock, [ownGroupNote]);
      await emitMessages(sock, [ownGroupNote]);

      expect(readIds.flatMap(([keys]) => keys.map((key) => key.id))).toEqual([
        "own-group-note",
        "own-group-note",
      ]);
    });
  });

  it("neither hands over nor pauses for the echo of a gateway send that WhatsApp delivers under the LID of the chat", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const events = collectPausedMessages();
    await withInbox(async ({ listener, onMessage, sock }) => {
      const replyJid = "441134960999@s.whatsapp.net";
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue(replyJid);
      sock.sendMessage.mockResolvedValueOnce({ key: { id: "gateway-reply" } });
      await listener.sendMessage(replyJid, "your table is ready");
      await emitMessages(sock, [
        {
          id: "gateway-reply",
          message: text("your table is ready"),
          sentAtMs: startMs,
          fromMe: true,
          remoteJid: "777@lid",
        },
      ]);
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: guestMessage("after-gateway-echo-guest", replyJid),
      });
      await waitForInboundWorkDrained();

      expect(events).toEqual([]);
      expect(agentSenders(onMessage)).toEqual(["+441134960999"]);
    });
  });

  it("does not hand over a guest message again when WhatsApp delivers it under the LID a day later", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const events = collectPausedMessages();
    await withInbox(async ({ sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");
      const guestNote = {
        id: "guest-late-alias",
        message: text("see you at 8"),
        sentAtMs: startMs,
      };
      emitFromPhone(sock, "staff-day-one", startMs / 1000);
      await waitForInboundWorkDrained();
      await emitMessages(sock, [guestNote]);
      const nextDayMs = startMs + 25 * 60 * 60_000;
      vi.setSystemTime(nextDayMs);
      emitFromPhone(sock, "staff-day-two", nextDayMs / 1000);
      await waitForInboundWorkDrained();
      await emitMessages(sock, [{ ...guestNote, remoteJid: "777@lid" }]);

      expect(events.map((event) => event.messageId)).toEqual([
        "staff-day-one",
        "guest-late-alias",
        "staff-day-two",
      ]);
    });
  });

  it("hands over a message once when WhatsApp delivers it again or under a second JID", async () => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const events = collectPausedMessages(async () => undefined);
    await withInbox(async ({ sock }) => {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");
      const staffReply = { id: "staff-once", message: text("hi"), sentAtMs: startMs, fromMe: true };
      const guestReply = { id: "guest-once", message: text("thanks"), sentAtMs: startMs };
      for (const message of [staffReply, guestReply]) {
        await emitMessages(sock, [message]);
        resetWebInboundDedupeForTests();
        await emitMessages(sock, [{ ...message, remoteJid: "777@lid" }]);
        await emitMessages(sock, [message]);
        await emitMessages(sock, [message], "append");
      }
      await emitMessages(sock, [{ ...guestReply, id: "guest-next" }]);

      expect(events.map((event) => event.messageId)).toEqual([
        "staff-once",
        "guest-once",
        "guest-next",
      ]);
    });
  });

  it.each<{ name: string; handler: HookHandler }>([
    {
      name: "throws",
      handler: async () => {
        throw new Error("app unreachable");
      },
    },
    { name: "never answers", handler: () => new Promise(() => {}) },
  ])("keeps the pause and the next messages when the handler $name", async ({ handler }) => {
    const startMs = freezeClock();
    configureStaffPause(30);
    const pausedMessage = vi.fn(handler);
    registerHooks({ paused_message: pausedMessage });
    await withInbox(async ({ onMessage, sock }) => {
      emitFromPhone(sock, "staff-fault", startMs / 1000);
      await waitForInboundWorkDrained();
      emitGuestMessages(sock, "fault-first");
      emitGuestMessages(sock, "fault-second");
      await waitForInboundWorkDrained();

      expect(agentSenders(onMessage)).toEqual(["+888", "+888"]);
      expect(
        pausedMessage.mock.calls.map(([event]) => (event as { messageId: string }).messageId),
      ).toEqual(["staff-fault", "fault-first-guest", "fault-second-guest"]);
    });
  });
});
