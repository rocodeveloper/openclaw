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
import {
  buildNotifyMessageUpsert,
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

function configureStaffPause(minutes: number) {
  mockLoadConfig.mockReturnValue({
    channels: { whatsapp: { allowFrom: ["*"], staffPause: { minutes } } },
    messages: DEFAULT_MESSAGES_CFG,
  });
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
