import { createHash } from "node:crypto";
import { DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";
import { createBoundedStateAccess } from "./bounded-state.js";
import { WHATSAPP_COMPLETED_INBOUND_RETENTION } from "./durable-receive.js";

export const LONGEST_STAFF_PAUSE_MS = 1_440 * 60_000;
const MESSAGE_RECORD_MAX_ENTRIES = 50_000;
const REPLAYABLE_MESSAGE_RETENTION_MS =
  WHATSAPP_COMPLETED_INBOUND_RETENTION.ttlMs + DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS;

const REPLAYABLE_MESSAGE_STORE = {
  maxEntries: MESSAGE_RECORD_MAX_ENTRIES,
  overflowPolicy: "reject-new",
  defaultTtlMs: REPLAYABLE_MESSAGE_RETENTION_MS,
} satisfies Omit<OpenKeyedStoreOptions, "namespace">;

const PAUSED_MESSAGE_HANDOVER_STORE = {
  ...REPLAYABLE_MESSAGE_STORE,
  namespace: "whatsapp.paused-message-handovers",
} satisfies OpenKeyedStoreOptions;

const GUEST_DECISION_STORE = {
  ...REPLAYABLE_MESSAGE_STORE,
  namespace: "whatsapp.guest-decisions",
} satisfies OpenKeyedStoreOptions;

const STAFF_DECISION_STORE = {
  ...REPLAYABLE_MESSAGE_STORE,
  namespace: "whatsapp.staff-decisions",
} satisfies OpenKeyedStoreOptions;

const OUTBOUND_MESSAGE_STORE = {
  namespace: "whatsapp.outbound-messages",
  maxEntries: MESSAGE_RECORD_MAX_ENTRIES,
  defaultTtlMs: LONGEST_STAFF_PAUSE_MS,
} satisfies OpenKeyedStoreOptions;

type MessageRef = { accountId: string; messageId: string };

export type PauseDecision = { pauseEndsAt: number | null };

type StaffDecision = PauseDecision & { chatKey: string };

const messageState = createBoundedStateAccess(
  "message-state",
  "WhatsApp persistent message state failed",
);

function buildMessageRecordKey(message: MessageRef): string {
  return createHash("sha256").update(`${message.accountId}\n${message.messageId}`).digest("hex");
}

export function buildChatRecordKey(params: { accountId: string; chat: string }): string {
  return createHash("sha256").update(`${params.accountId}\n${params.chat}`).digest("hex");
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

function isPauseEnd(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isPauseDecision(value: unknown): value is PauseDecision {
  return (
    typeof value === "object" &&
    value !== null &&
    "pauseEndsAt" in value &&
    isPauseEnd(value.pauseEndsAt)
  );
}

function isStaffDecision(value: unknown): value is StaffDecision {
  return isPauseDecision(value) && "chatKey" in value && typeof value.chatKey === "string";
}

export async function claimStoredHandover(message: MessageRef): Promise<boolean> {
  const claim = await messageState.attempt(() =>
    openMessageStore<true>(PAUSED_MESSAGE_HANDOVER_STORE).registerIfAbsent(
      buildMessageRecordKey(message),
      true,
    ),
  );
  return claim.settled && claim.value;
}

async function readDecision(
  options: OpenKeyedStoreOptions,
  message: MessageRef,
): Promise<PauseDecision | undefined> {
  const read = await messageState.attempt(() =>
    openMessageStore<unknown>(options).lookup(buildMessageRecordKey(message)),
  );
  return read.settled && isPauseDecision(read.value)
    ? { pauseEndsAt: read.value.pauseEndsAt }
    : undefined;
}

async function settleDecision(
  options: OpenKeyedStoreOptions,
  message: MessageRef,
  decision: PauseDecision,
): Promise<PauseDecision> {
  const key = buildMessageRecordKey(message);
  const settled = await messageState.attempt(async () => {
    const store = openMessageStore<unknown>(options);
    if (await store.registerIfAbsent(key, decision)) {
      return decision;
    }
    const first = await store.lookup(key);
    return isPauseDecision(first) ? first : decision;
  });
  return { pauseEndsAt: settled.settled ? settled.value.pauseEndsAt : decision.pauseEndsAt };
}

export function readGuestDecision(message: MessageRef): Promise<PauseDecision | undefined> {
  return readDecision(GUEST_DECISION_STORE, message);
}

export function settleGuestDecision(
  message: MessageRef & { pauseEndsAt: number | undefined },
): Promise<PauseDecision> {
  return settleDecision(GUEST_DECISION_STORE, message, {
    pauseEndsAt: message.pauseEndsAt ?? null,
  });
}

export function readStaffDecision(message: MessageRef): Promise<PauseDecision | undefined> {
  return readDecision(STAFF_DECISION_STORE, message);
}

export function settleStaffDecision(
  message: MessageRef & { chat: string; pauseEndsAt: number | undefined },
): Promise<PauseDecision> {
  const decision: StaffDecision = {
    pauseEndsAt: message.pauseEndsAt ?? null,
    chatKey: buildChatRecordKey(message),
  };
  return settleDecision(STAFF_DECISION_STORE, message, decision);
}

export async function readStaffDecisionPauses(): Promise<ReadonlyMap<string, number>> {
  const pauses = new Map<string, number>();
  for (const { value } of await openMessageStore<unknown>(STAFF_DECISION_STORE).entries()) {
    if (isStaffDecision(value) && value.pauseEndsAt !== null) {
      pauses.set(value.chatKey, Math.max(pauses.get(value.chatKey) ?? 0, value.pauseEndsAt));
    }
  }
  return pauses;
}

export async function rememberStoredOutboundMessage(message: MessageRef): Promise<void> {
  await messageState.attempt(() =>
    openMessageStore<true>(OUTBOUND_MESSAGE_STORE).register(buildMessageRecordKey(message), true),
  );
}

export async function isStoredOutboundMessage(message: MessageRef): Promise<boolean> {
  const read = await messageState.attempt(() =>
    openMessageStore<true>(OUTBOUND_MESSAGE_STORE).lookup(buildMessageRecordKey(message)),
  );
  return read.settled && read.value === true;
}
