import type { proto } from "baileys";
import { fireAndForgetBoundedHook } from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { claimPausedMessageHandover } from "./dedupe.js";
import { extractInboundContent, projectWhatsAppInboundMessage } from "./extract.js";
import type { WhatsAppPausedInboundMessage } from "./message-normalization.js";
import { claimStoredHandover } from "./message-records.js";

const HANDOVER_LIMITS = { maxConcurrency: 8, maxQueue: 128, timeoutMs: 10_000 };

function resolvePausedMessageContent(message: proto.IMessage | undefined) {
  const { body, mediaKind } = extractInboundContent(projectWhatsAppInboundMessage(message));
  if (body) {
    return { content: body };
  }
  return mediaKind ? { mediaKind } : undefined;
}

export async function handOverPausedMessage(params: {
  accountId: string;
  message: proto.IMessage | undefined;
  paused: WhatsAppPausedInboundMessage;
  skipStaleAppend: boolean;
  isStaffPauseOn: () => boolean;
  logWarning: (message: string) => void;
}): Promise<void> {
  const { accountId } = params;
  const { direction, conversationId, messageId, timestampMs } = params.paused;
  if (direction === "guest" && params.skipStaleAppend) {
    return;
  }
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("paused_message")) {
    return;
  }
  const content = resolvePausedMessageContent(params.message);
  if (!content || !claimPausedMessageHandover({ accountId, messageId })) {
    return;
  }
  if (!(await claimStoredHandover({ accountId, messageId }))) {
    return;
  }
  fireAndForgetBoundedHook(
    async () => {
      if (!params.isStaffPauseOn()) {
        return;
      }
      await hookRunner.runPausedMessage(
        {
          channel: "whatsapp",
          accountId,
          conversationId,
          messageId,
          timestampMs,
          direction,
          ...content,
        },
        { channelId: "whatsapp", accountId, conversationId },
      );
    },
    "whatsapp: paused_message plugin hook failed",
    params.logWarning,
    HANDOVER_LIMITS,
  );
}
