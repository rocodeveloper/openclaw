import { createHash } from "node:crypto";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";
import { createBoundedStateAccess } from "./bounded-state.js";
import { WHATSAPP_COMPLETED_INBOUND_RETENTION } from "./durable-receive.js";

export const LONGEST_STAFF_PAUSE_MS = 1_440 * 60_000;
const MESSAGE_RECORD_MAX_ENTRIES = 50_000;

const PAUSED_MESSAGE_HANDOVER_STORE = {
  namespace: "whatsapp.paused-message-handovers",
  maxEntries: MESSAGE_RECORD_MAX_ENTRIES,
  defaultTtlMs: WHATSAPP_COMPLETED_INBOUND_RETENTION.ttlMs,
} satisfies OpenKeyedStoreOptions;

const PAUSE_DECISION_STORE = {
  namespace: "whatsapp.pause-decisions",
  maxEntries: MESSAGE_RECORD_MAX_ENTRIES,
  defaultTtlMs: WHATSAPP_COMPLETED_INBOUND_RETENTION.ttlMs,
} satisfies OpenKeyedStoreOptions;

const OUTBOUND_MESSAGE_STORE = {
  namespace: "whatsapp.outbound-messages",
  maxEntries: MESSAGE_RECORD_MAX_ENTRIES,
  defaultTtlMs: LONGEST_STAFF_PAUSE_MS,
} satisfies OpenKeyedStoreOptions;

type MessageRef = { accountId: string; messageId: string };

export type PauseDecision = { pauseEndsAt: number | null };

const messageState = createBoundedStateAccess(
  "message-state",
  "WhatsApp persistent message state failed",
);

function buildMessageRecordKey(message: MessageRef): string {
  return createHash("sha256").update(`${message.accountId}\n${message.messageId}`).digest("hex");
}

function openMessageStore<T>(options: OpenKeyedStoreOptions) {
  const store = getOptionalWhatsAppRuntime()?.state.openKeyedStore<T>(options);
  if (!store) {
    throw Object.assign(new Error("WhatsApp state store is not available"), {
      name: "PluginStateStoreError",
      code: "PLUGIN_STATE_UNAVAILABLE",
    });
  }
  return store;
}

function isPauseDecision(value: unknown): value is PauseDecision {
  if (typeof value !== "object" || value === null || !("pauseEndsAt" in value)) {
    return false;
  }
  const { pauseEndsAt } = value;
  return pauseEndsAt === null || (typeof pauseEndsAt === "number" && Number.isFinite(pauseEndsAt));
}

export async function claimStoredHandover(message: MessageRef): Promise<boolean> {
  const claim = await messageState.attempt(() =>
    openMessageStore<true>(PAUSED_MESSAGE_HANDOVER_STORE).registerIfAbsent(
      buildMessageRecordKey(message),
      true,
    ),
  );
  return !claim.settled || claim.value;
}

export async function readPauseDecision(message: MessageRef): Promise<PauseDecision | undefined> {
  const read = await messageState.attempt(() =>
    openMessageStore<unknown>(PAUSE_DECISION_STORE).lookup(buildMessageRecordKey(message)),
  );
  return read.settled && isPauseDecision(read.value) ? read.value : undefined;
}

export async function storePauseDecision(
  message: MessageRef & { pauseEndsAt: number | undefined },
): Promise<void> {
  const decision: PauseDecision = { pauseEndsAt: message.pauseEndsAt ?? null };
  await messageState.attempt(() =>
    openMessageStore<PauseDecision>(PAUSE_DECISION_STORE).register(
      buildMessageRecordKey(message),
      decision,
    ),
  );
}

export function rememberStoredOutboundMessage(message: MessageRef): void {
  void messageState.attempt(() =>
    openMessageStore<true>(OUTBOUND_MESSAGE_STORE).register(buildMessageRecordKey(message), true),
  );
}

export async function isStoredOutboundMessage(message: MessageRef): Promise<boolean> {
  const read = await messageState.attempt(() =>
    openMessageStore<true>(OUTBOUND_MESSAGE_STORE).lookup(buildMessageRecordKey(message)),
  );
  return read.settled && read.value === true;
}

export function resetMessageRecordWarning(): void {
  messageState.resetWarning();
}
