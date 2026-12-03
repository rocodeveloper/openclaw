import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  type PluginHookRegistration,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeWhatsAppDurableInboundMessage } from "./inbound/durable-payload.js";
import {
  createWhatsAppDurableInboundMessageId,
  createWhatsAppDurableInboundQueue,
} from "./inbound/durable-receive.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_MESSAGES_CFG,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  openInboxMonitor,
  resetWebInboundDedupeForTests,
  waitForInboundWorkDrained,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppRuntime, setWhatsAppRuntime } from "./runtime.js";

type Inbox = Awaited<ReturnType<typeof openInboxMonitor>>;

const guestJid = "999@s.whatsapp.net";
const guestLid = "777@lid";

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
}) {
  return {
    key: { id: params.id, fromMe: params.fromMe ?? false, remoteJid: params.remoteJid ?? guestJid },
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

async function restartGatewayWithEmptyQueue() {
  resetWebInboundDedupeForTests();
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

const STATE_SETTLE_TIMEOUT_MS = 10_000;

async function waitForSettledRows() {
  const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
  await vi.waitFor(async () => {
    expect(await queue.listUnsettled?.()).toEqual({ pending: [], claims: [] });
  }, STATE_SETTLE_TIMEOUT_MS);
  await waitForInboundWorkDrained();
}

describe("WhatsApp staff pause recovery", () => {
  installWebMonitorInboxUnitTestHooks();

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
      sock.sendMessage.mockResolvedValueOnce({ key: { id: "gateway-reply" } });
      await listener.sendMessage(guestJid, "your table is ready");
      resetWebInboundDedupeForTests();
      emitMessage(sock, chatMessage({ id: "gateway-reply", sentAtMs: startMs, fromMe: true }));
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
});
