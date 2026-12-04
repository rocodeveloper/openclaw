import type { AnyMessageContent, WAMessage } from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { isWhatsAppE164Phone } from "../normalize-target.js";
import { checkInboundAccessControl } from "./access-control.js";
import { isRecentOutboundMessage } from "./dedupe.js";
import { hasInboundUserContent } from "./extract.js";
import type { WhatsAppGroupMetadataCacheOwner } from "./group-metadata-cache.js";
import {
  isStoredOutboundMessage,
  LONGEST_STAFF_PAUSE_MS,
  readGuestDecision,
  readStaffDecision,
  settleGuestDecision,
  settleStaffDecision,
  type PauseDecision,
} from "./message-records.js";
import { isJidGroup } from "./runtime-api.js";
import type { WhatsAppAttachedSocketSession } from "./socket-session.js";
import {
  describeStaffPause,
  getActiveStaffPauseEnd,
  isRememberedOwnSend,
  maskChatForLog,
  recordStaffPauseEnd,
  rememberOwnSend,
  resolveStaffPauseEnd,
  resolveStaffPauseMinutes,
} from "./staff-pause.js";

type ChatMessage = {
  chat: string;
  messageId: string | undefined;
  timestampMs: number | undefined;
  receivedAtMs: number;
};

type HookRunner = NonNullable<ReturnType<typeof getGlobalHookRunner>>;

type PendingStaffMessage = { chat: string | undefined; settled: Promise<void> };

type PendingStaffMessageTracker = { identify: (chat: string) => void; settle: () => void };

const CHAT_LOOKUP_WAIT_MS = 2_000;
const LID_JID_RE = /@(?:lid|hosted\.lid)$/;
const PHONE_JID_RE = /^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|hosted)$/;

function readPhoneJid(jid: string | null | undefined): string | undefined {
  if (!jid) {
    return undefined;
  }
  const digits = PHONE_JID_RE.exec(jid)?.[1];
  return digits !== undefined && isWhatsAppE164Phone(`+${digits}`) ? jid : undefined;
}

export class StaffChatLookupPendingError extends Error {
  readonly code = "WHATSAPP_STAFF_CHAT_LOOKUP_PENDING";

  constructor() {
    super("WhatsApp staff message chat lookup did not answer in time; the message will be retried");
    this.name = "StaffChatLookupPendingError";
  }
}

function withinChatLookupWait<T>(lookup: () => Promise<T>, fallback: T): Promise<T> {
  return raceWithTimeout(lookup, CHAT_LOOKUP_WAIT_MS, () => fallback);
}

export type WhatsAppPausedInboundMessage = {
  kind: "paused";
  direction: Parameters<HookRunner["runPausedMessage"]>[0]["direction"];
  conversationId: string;
  messageId: string;
  timestampMs: number;
};

export type WhatsAppNormalizedInboundMessage = Extract<
  NonNullable<
    Awaited<ReturnType<ReturnType<typeof createWhatsAppInboundMessageNormalizer>["normalize"]>>
  >,
  { kind: "admitted" }
>;

function toPausedMessage(
  direction: WhatsAppPausedInboundMessage["direction"],
  message: ChatMessage,
): WhatsAppPausedInboundMessage | null {
  if (message.messageId === undefined) {
    return null;
  }
  return {
    kind: "paused",
    direction,
    conversationId: message.chat,
    messageId: message.messageId,
    timestampMs: message.timestampMs ?? message.receivedAtMs,
  };
}

const unresolvedStaffMessagesByAccount = new Map<string, Map<string, number>>();

export function resetUnresolvedStaffMessages(): void {
  unresolvedStaffMessagesByAccount.clear();
}

export function createWhatsAppInboundMessageNormalizer(options: {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  accountId: string;
  verbose: boolean;
  socketSession: WhatsAppAttachedSocketSession;
  groupMetadata: WhatsAppGroupMetadataCacheOwner;
  parseTimestampSeconds: (value: unknown) => number | undefined;
  logVerbose: (message: string) => void;
  logInfo: (message: string) => void;
}) {
  const { socketSession, groupMetadata } = options;
  const pendingStaffMessages = new Set<PendingStaffMessage>();
  const unresolvedStaffMessages =
    unresolvedStaffMessagesByAccount.get(options.accountId) ?? new Map<string, number>();
  unresolvedStaffMessagesByAccount.set(options.accountId, unresolvedStaffMessages);
  const isStaffPauseOn = () =>
    resolveStaffPauseMinutes({
      cfg: options.loadConfig?.() ?? options.cfg,
      accountId: options.accountId,
    }) > 0;
  const pendingStaffClassificationsByMessage = new Map<string, Promise<boolean>>();
  const shouldSkipRecentOutboundEcho = (msg: WAMessage): boolean => {
    const id = msg.key?.id ?? undefined;
    const remoteJid = msg.key?.remoteJid;
    if (
      !msg.key?.fromMe ||
      !id ||
      !remoteJid ||
      !isRecentOutboundMessage({
        accountId: options.accountId,
        remoteJid,
        alternateRemoteJid: msg.key?.remoteJidAlt,
        messageId: id,
      })
    ) {
      return false;
    }
    options.logVerbose("Skipping recent outbound WhatsApp echo");
    return true;
  };

  const isEchoUnderEquivalentDirectChatJid = async (msg: WAMessage, remoteJid: string) => {
    const messageId = msg.key?.id;
    if (!msg.key?.fromMe || !messageId) {
      return false;
    }
    const equivalentJids = await withinChatLookupWait(
      () => socketSession.resolveReactionTargetJids(remoteJid),
      [remoteJid],
    );
    const echo =
      equivalentJids.some((jid) =>
        isRecentOutboundMessage({ accountId: options.accountId, remoteJid: jid, messageId }),
      ) ||
      (isStaffPauseOn() &&
        (await isStoredOutboundMessage({ accountId: options.accountId, messageId })));
    if (echo) {
      options.logVerbose("Skipping recent outbound WhatsApp echo");
    }
    return echo;
  };

  const isClaimedAsOwnSend = async (message: ChatMessage): Promise<boolean> => {
    const claim = await getGlobalHookRunner()?.runStaffMessage(
      {
        channel: "whatsapp",
        accountId: options.accountId,
        conversationId: message.chat,
        messageId: message.messageId,
        timestampMs: message.timestampMs,
      },
      { channelId: "whatsapp", accountId: options.accountId, conversationId: message.chat },
    );
    return claim?.ownSend === true;
  };

  const logOwnSend = (chat: string) => {
    options.logInfo(`staff message: chat=${maskChatForLog(chat)} own send, no pause`);
  };

  const logStaffPause = (chat: string, pauseMinutes: number, pauseEndsAt: number | undefined) => {
    options.logInfo(
      `staff message: chat=${maskChatForLog(chat)} ${describeStaffPause({ pauseMinutes, pauseEndsAt })}`,
    );
  };

  const logStoredStaffDecision = (chat: string, pauseEndsAt: number | undefined) => {
    const decision =
      pauseEndsAt === undefined ? "no pause" : `pause until ${new Date(pauseEndsAt).toISOString()}`;
    options.logInfo(`staff message: chat=${maskChatForLog(chat)} decided at receipt, ${decision}`);
  };

  const trackPendingStaffMessage = (): PendingStaffMessageTracker => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const pending: PendingStaffMessage = { chat: undefined, settled: promise };
    pendingStaffMessages.add(pending);
    return {
      identify: (chat) => {
        pending.chat = chat;
      },
      settle: () => {
        pendingStaffMessages.delete(pending);
        resolve();
      },
    };
  };

  const hasUnresolvedStaffMessage = (now: number): boolean => {
    for (const [messageId, expiresAt] of unresolvedStaffMessages) {
      if (expiresAt <= now) {
        unresolvedStaffMessages.delete(messageId);
      }
    }
    return unresolvedStaffMessages.size > 0;
  };

  const pendingStaffMessagesOf = (chat: string): Promise<void>[] =>
    [...pendingStaffMessages]
      .filter((pending) => pending.chat === undefined || pending.chat === chat)
      .map((pending) => pending.settled);

  const shareClassification = (messageKey: string, ownSend: Promise<boolean>) => {
    pendingStaffClassificationsByMessage.set(messageKey, ownSend);
    const untrack = () => {
      pendingStaffClassificationsByMessage.delete(messageKey);
    };
    void ownSend.then(untrack, untrack);
  };

  const applyStoredStaffDecision = async (
    message: ChatMessage,
    decision: PauseDecision,
  ): Promise<WhatsAppPausedInboundMessage | null> => {
    if (decision.pauseEndsAt === null) {
      logStoredStaffDecision(message.chat, undefined);
      return null;
    }
    logStoredStaffDecision(
      message.chat,
      await recordStaffPauseEnd({
        accountId: options.accountId,
        chat: message.chat,
        pauseEndsAt: decision.pauseEndsAt,
      }),
    );
    return toPausedMessage("staff", message);
  };

  const classifyStaffMessage = async (
    message: ChatMessage & { cfg: OpenClawConfig },
  ): Promise<WhatsAppPausedInboundMessage | null> => {
    const pauseMinutes = resolveStaffPauseMinutes({
      cfg: message.cfg,
      accountId: options.accountId,
    });
    const sentAtMs = Math.min(message.receivedAtMs, message.timestampMs ?? message.receivedAtMs);
    const decisionRef =
      pauseMinutes > 0 &&
      message.messageId !== undefined &&
      sentAtMs > message.receivedAtMs - LONGEST_STAFF_PAUSE_MS
        ? { accountId: options.accountId, messageId: message.messageId }
        : undefined;
    const storedDecision = decisionRef && (await readStaffDecision(decisionRef));
    if (storedDecision) {
      return applyStoredStaffDecision(message, storedDecision);
    }
    const settleDecision = async (pauseEndsAt: number | undefined): Promise<PauseDecision> =>
      decisionRef
        ? settleStaffDecision({ ...decisionRef, chat: message.chat, pauseEndsAt })
        : { pauseEndsAt: pauseEndsAt ?? null };
    const pauseEndsAt = resolveStaffPauseEnd({
      pauseMinutes,
      sentAtMs,
      now: message.receivedAtMs,
    });
    if (pauseEndsAt === undefined) {
      await settleDecision(undefined);
      logStaffPause(message.chat, pauseMinutes, undefined);
      return null;
    }
    const chatKey = { accountId: options.accountId, chat: message.chat };
    const ownSendKey =
      message.messageId === undefined ? undefined : { ...chatKey, messageId: message.messageId };
    if (ownSendKey && isRememberedOwnSend(ownSendKey)) {
      logOwnSend(message.chat);
      return null;
    }
    const messageKey = ownSendKey && `${ownSendKey.chat}:${ownSendKey.messageId}`;
    const shared =
      messageKey === undefined ? undefined : pendingStaffClassificationsByMessage.get(messageKey);
    if (shared) {
      return (await shared) ? null : toPausedMessage("staff", message);
    }
    const ownSend = isClaimedAsOwnSend(message).then(async (claimed) => {
      const decision = await settleDecision(claimed ? undefined : pauseEndsAt);
      if (claimed) {
        if (ownSendKey) {
          rememberOwnSend({ ...ownSendKey, pauseMinutes });
        }
        logOwnSend(message.chat);
        return true;
      }
      if (decision.pauseEndsAt === null) {
        logStoredStaffDecision(message.chat, undefined);
        return true;
      }
      logStaffPause(
        message.chat,
        pauseMinutes,
        await recordStaffPauseEnd({ ...chatKey, pauseEndsAt: decision.pauseEndsAt }),
      );
      return false;
    });
    if (messageKey !== undefined) {
      shareClassification(messageKey, ownSend);
    }
    return (await ownSend) ? null : toPausedMessage("staff", message);
  };

  const resolveGuestPauseEnd = async (
    chat: string,
    receivedAtMs: number,
  ): Promise<number | undefined> => {
    const readPauseEnd = () =>
      getActiveStaffPauseEnd({ accountId: options.accountId, chat, receivedAtMs });
    const pendingOfChat = pendingStaffMessagesOf(chat);
    const existingPauseEnd = await readPauseEnd();
    if (existingPauseEnd !== undefined) {
      return existingPauseEnd;
    }
    if (pendingOfChat.length > 0) {
      await Promise.all(pendingOfChat);
    }
    const pauseEndsAt = pendingOfChat.length > 0 ? await readPauseEnd() : undefined;
    if (pauseEndsAt === undefined && hasUnresolvedStaffMessage(Date.now())) {
      throw new StaffChatLookupPendingError();
    }
    return pauseEndsAt;
  };

  const resolveGuestPause = async (message: ChatMessage): Promise<number | undefined> => {
    const decisionRef =
      message.messageId === undefined
        ? undefined
        : { accountId: options.accountId, messageId: message.messageId };
    const storedDecision = decisionRef && (await readGuestDecision(decisionRef));
    if (storedDecision) {
      return storedDecision.pauseEndsAt ?? undefined;
    }
    const pauseEndsAt = await resolveGuestPauseEnd(message.chat, message.receivedAtMs);
    if (!decisionRef) {
      return pauseEndsAt;
    }
    const decision = await settleGuestDecision({ ...decisionRef, pauseEndsAt });
    return decision.pauseEndsAt ?? undefined;
  };

  const resolveStaffChat = async (msg: WAMessage, remoteJid: string, receivedAtMs: number) => {
    const lookupPending = Symbol("lookup-pending");
    const lid = LID_JID_RE.test(remoteJid);
    const lookupJid = lid ? (readPhoneJid(msg.key?.remoteJidAlt) ?? remoteJid) : remoteJid;
    const chat = await withinChatLookupWait<string | null | typeof lookupPending>(
      () => socketSession.resolveInboundJid(lookupJid),
      lookupPending,
    );
    if (chat !== lookupPending && (chat !== null || !lid)) {
      return chat;
    }
    const messageId = msg.key?.id;
    if (messageId) {
      unresolvedStaffMessages.set(messageId, receivedAtMs + LONGEST_STAFF_PAUSE_MS);
    }
    throw new StaffChatLookupPendingError();
  };

  const resolveChat = (
    msg: WAMessage,
    remoteJid: string,
    receivedAtMs: number,
    staffMessage: PendingStaffMessageTracker | undefined,
  ) =>
    staffMessage && isStaffPauseOn()
      ? resolveStaffChat(msg, remoteJid, receivedAtMs)
      : socketSession.resolveInboundJid(remoteJid);

  const normalizeChatMessage = async (
    msg: WAMessage,
    remoteJid: string,
    group: boolean,
    receivedAtMs: number,
    staffMessage?: PendingStaffMessageTracker,
  ) => {
    const id = msg.key?.id ?? undefined;
    const participantJid = msg.key?.participant ?? undefined;
    const from = group ? remoteJid : await resolveChat(msg, remoteJid, receivedAtMs, staffMessage);
    if (!from) {
      return null;
    }
    staffMessage?.identify(from);
    const senderE164 = group
      ? participantJid
        ? await socketSession.resolveInboundJid(participantJid)
        : null
      : from;

    let groupSubject: string | undefined;
    let groupParticipants: string[] | undefined;
    if (group) {
      const meta = await groupMetadata.get(remoteJid);
      groupSubject = meta.subject;
      groupParticipants = meta.participants;
    }
    const messageTimestampSeconds = options.parseTimestampSeconds(msg.messageTimestamp);
    const messageTimestampMs =
      messageTimestampSeconds !== undefined ? messageTimestampSeconds * 1000 : undefined;
    const accessCfg = options.loadConfig?.() ?? options.cfg;
    const isFromMe = Boolean(msg.key?.fromMe);
    const chatMessage: ChatMessage = {
      chat: from,
      messageId: id,
      timestampMs: messageTimestampMs,
      receivedAtMs,
    };
    const access = await checkInboundAccessControl({
      cfg: accessCfg,
      accountId: options.accountId,
      from,
      selfE164: socketSession.self.e164 ?? null,
      senderE164,
      senderJid: participantJid,
      group,
      pushName: msg.pushName ?? undefined,
      isFromMe,
      messageTimestampMs,
      connectedAtMs: socketSession.connectedAtMs,
      verbose: options.verbose,
      sock: {
        sendMessage: (jid: string, content: AnyMessageContent) =>
          socketSession.sendTrackedMessage(jid, content),
      },
      remoteJid,
    });
    if (!access.allowed) {
      if (!group && isFromMe && from !== socketSession.self.e164) {
        return classifyStaffMessage({ ...chatMessage, cfg: accessCfg });
      }
      return null;
    }
    if (
      !group &&
      !isFromMe &&
      resolveStaffPauseMinutes({ cfg: accessCfg, accountId: options.accountId }) > 0
    ) {
      const pauseEndsAt = await resolveGuestPause(chatMessage);
      if (pauseEndsAt !== undefined) {
        options.logInfo(
          `staff pause active: chat=${maskChatForLog(from)} until ${new Date(pauseEndsAt).toISOString()}, skipping agent`,
        );
        return toPausedMessage("guest", chatMessage);
      }
    }

    return {
      kind: "admitted" as const,
      id,
      remoteJid,
      group,
      participantJid,
      from,
      senderE164,
      groupSubject,
      groupParticipants,
      messageTimestampMs,
      access,
    };
  };

  const normalize = async (msg: WAMessage, receivedAtMs: number) => {
    const remoteJid = msg.key?.remoteJid;
    if (!remoteJid || remoteJid.endsWith("@status") || remoteJid.endsWith("@broadcast")) {
      return null;
    }

    const group = isJidGroup(remoteJid) === true;
    // Gateway-originated echoes must never become new inbound work, including
    // self-chat replies that return on the same upsert stream.
    if (shouldSkipRecentOutboundEcho(msg)) {
      return null;
    }
    // Receipts, presence, and protocol messages share the upsert stream. Gate
    // access control on actual user content to avoid unsolicited pairing replies.
    if (!hasInboundUserContent(msg.message ?? undefined)) {
      return null;
    }
    if (group || !msg.key?.fromMe) {
      return normalizeChatMessage(msg, remoteJid, group, receivedAtMs);
    }
    if (!isStaffPauseOn()) {
      if (msg.key?.id) {
        unresolvedStaffMessages.delete(msg.key.id);
      }
      return (await isEchoUnderEquivalentDirectChatJid(msg, remoteJid))
        ? null
        : normalizeChatMessage(msg, remoteJid, group, receivedAtMs);
    }
    const staffMessage = trackPendingStaffMessage();
    let chatLookupPending = false;
    try {
      if (await isEchoUnderEquivalentDirectChatJid(msg, remoteJid)) {
        return null;
      }
      return await normalizeChatMessage(msg, remoteJid, group, receivedAtMs, staffMessage);
    } catch (error) {
      chatLookupPending = error instanceof StaffChatLookupPendingError;
      throw error;
    } finally {
      if (!chatLookupPending && msg.key?.id) {
        unresolvedStaffMessages.delete(msg.key.id);
      }
      staffMessage.settle();
    }
  };

  return { normalize, shouldSkipRecentOutboundEcho } as const;
}
