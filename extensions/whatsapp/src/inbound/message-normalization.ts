import type { AnyMessageContent, WAMessage } from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { checkInboundAccessControl } from "./access-control.js";
import { isRecentOutboundMessage } from "./dedupe.js";
import { hasInboundUserContent } from "./extract.js";
import type { WhatsAppGroupMetadataCacheOwner } from "./group-metadata-cache.js";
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
  const pendingStaffClassificationsByChat = new Map<string, Set<Promise<boolean>>>();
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
    options.logVerbose(`Skipping recent outbound WhatsApp echo ${id} for ${remoteJid}`);
    return true;
  };

  const isEchoUnderEquivalentDirectChatJid = async (msg: WAMessage, remoteJid: string) => {
    const messageId = msg.key?.id;
    if (!msg.key?.fromMe || !messageId) {
      return false;
    }
    const equivalentJids = await socketSession.resolveReactionTargetJids(remoteJid);
    const echo = equivalentJids.some((jid) =>
      isRecentOutboundMessage({ accountId: options.accountId, remoteJid: jid, messageId }),
    );
    if (echo) {
      options.logVerbose(`Skipping recent outbound WhatsApp echo ${messageId} for ${remoteJid}`);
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
    options.logInfo(
      `staff message: account=${options.accountId} chat=${maskChatForLog(chat)} own send, no pause`,
    );
  };

  const logStaffPause = (chat: string, pauseMinutes: number, pauseEndsAt: number | undefined) => {
    options.logInfo(
      `staff message: account=${options.accountId} chat=${maskChatForLog(chat)} ${describeStaffPause({ pauseMinutes, pauseEndsAt })}`,
    );
  };

  const trackPendingClassification = (
    chat: string,
    messageKey: string | undefined,
    ownSend: Promise<boolean>,
  ) => {
    const pendingOfChat = pendingStaffClassificationsByChat.get(chat) ?? new Set();
    pendingOfChat.add(ownSend);
    pendingStaffClassificationsByChat.set(chat, pendingOfChat);
    if (messageKey !== undefined) {
      pendingStaffClassificationsByMessage.set(messageKey, ownSend);
    }
    const untrack = () => {
      pendingOfChat.delete(ownSend);
      if (pendingOfChat.size === 0) {
        pendingStaffClassificationsByChat.delete(chat);
      }
      if (messageKey !== undefined) {
        pendingStaffClassificationsByMessage.delete(messageKey);
      }
    };
    void ownSend.then(untrack, untrack);
  };

  const classifyStaffMessage = async (
    message: ChatMessage & { cfg: OpenClawConfig },
  ): Promise<WhatsAppPausedInboundMessage | null> => {
    const pauseMinutes = resolveStaffPauseMinutes({
      cfg: message.cfg,
      accountId: options.accountId,
    });
    const sentAtMs = Math.min(message.receivedAtMs, message.timestampMs ?? message.receivedAtMs);
    const pauseEndsAt = resolveStaffPauseEnd({
      pauseMinutes,
      sentAtMs,
      now: message.receivedAtMs,
    });
    if (pauseEndsAt === undefined) {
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
      if (claimed) {
        if (ownSendKey) {
          rememberOwnSend({ ...ownSendKey, pauseMinutes });
        }
        logOwnSend(message.chat);
      } else {
        logStaffPause(
          message.chat,
          pauseMinutes,
          await recordStaffPauseEnd({ ...chatKey, pauseEndsAt }),
        );
      }
      return claimed;
    });
    trackPendingClassification(message.chat, messageKey, ownSend);
    return (await ownSend) ? null : toPausedMessage("staff", message);
  };

  const resolveGuestPauseEnd = async (
    chat: string,
    receivedAtMs: number,
  ): Promise<number | undefined> => {
    const readPauseEnd = () =>
      getActiveStaffPauseEnd({ accountId: options.accountId, chat, receivedAtMs });
    const existingPauseEnd = await readPauseEnd();
    if (existingPauseEnd !== undefined) {
      return existingPauseEnd;
    }
    await Promise.allSettled(
      pendingStaffClassificationsByChat.get(chat) ?? new Set<Promise<boolean>>(),
    );
    return readPauseEnd();
  };

  const normalize = async (msg: WAMessage, receivedAtMs: number) => {
    const id = msg.key?.id ?? undefined;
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
    if (!group && (await isEchoUnderEquivalentDirectChatJid(msg, remoteJid))) {
      return null;
    }

    const participantJid = msg.key?.participant ?? undefined;
    const from = group ? remoteJid : await socketSession.resolveInboundJid(remoteJid);
    if (!from) {
      return null;
    }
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
      const pauseEndsAt = await resolveGuestPauseEnd(from, receivedAtMs);
      if (pauseEndsAt !== undefined) {
        options.logInfo(
          `staff pause active: account=${options.accountId} chat=${maskChatForLog(from)} until ${new Date(pauseEndsAt).toISOString()}, skipping agent`,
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

  return { normalize, shouldSkipRecentOutboundEcho } as const;
}
