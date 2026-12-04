import { DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS as LONGEST_DURABLE_REPLAY_DELAY_MS } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMergedWhatsAppAccountConfig } from "../account-config.js";
import { createBoundedStateAccess, resetStateStoreWarning } from "./bounded-state.js";
import { buildChatRecordKey, readStaffDecisionPauses } from "./message-records.js";
import { readStoredStaffPauses, storeStaffPauseEnd } from "./staff-pause-store.js";

const pauseEndsAtByChat = new Map<string, number>();
const ownSendExpiresAtByMessage = new Map<string, number>();
const PAUSE_SOURCES = {
  pauseStore: readStoredStaffPauses,
  staffDecisions: readStaffDecisionPauses,
} satisfies Record<string, () => Promise<ReadonlyMap<string, number> | undefined>>;
type PauseSource = keyof typeof PAUSE_SOURCES;
const PAUSE_SOURCE_NAMES = Object.keys(PAUSE_SOURCES) as PauseSource[];
const loadedPauseSources = new Set<PauseSource>();
let storedPausesLoad: Promise<void> | undefined;

const staffPauseState = createBoundedStateAccess(
  "staff-pause-state",
  "WhatsApp persistent staff pause state failed",
);

async function settleWithinStoreWait(operation: () => Promise<void>): Promise<void> {
  await staffPauseState.attempt(operation);
}

async function loadPauseSource(source: PauseSource): Promise<void> {
  if (loadedPauseSources.has(source)) {
    return;
  }
  await settleWithinStoreWait(async () => {
    const pauses = await PAUSE_SOURCES[source]();
    if (!pauses) {
      return;
    }
    const now = Date.now();
    for (const [chatKey, pauseEndsAt] of pauses) {
      if (pauseEndsAt > now) {
        extendPauseEnd(chatKey, pauseEndsAt);
      }
    }
    loadedPauseSources.add(source);
  });
}

async function loadStaffPauses(): Promise<void> {
  if (loadedPauseSources.size === PAUSE_SOURCE_NAMES.length) {
    return;
  }
  if (!storedPausesLoad) {
    storedPausesLoad = Promise.all(PAUSE_SOURCE_NAMES.map(loadPauseSource))
      .then(() => undefined)
      .finally(() => {
        storedPausesLoad = undefined;
      });
  }
  await storedPausesLoad;
}

function extendPauseEnd(chatKey: string, pauseEndsAt: number): number {
  const extendedPauseEndsAt = Math.max(pauseEndsAtByChat.get(chatKey) ?? 0, pauseEndsAt);
  pauseEndsAtByChat.set(chatKey, extendedPauseEndsAt);
  return extendedPauseEndsAt;
}

export function resolveStaffPauseMinutes(params: {
  cfg: OpenClawConfig;
  accountId: string;
}): number {
  const minutes = resolveMergedWhatsAppAccountConfig(params).staffPause?.minutes;
  return typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0 ? minutes : 0;
}

export function isStaffPauseEnabled(params: {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  accountId: string;
}): boolean {
  return (
    resolveStaffPauseMinutes({
      cfg: params.loadConfig?.() ?? params.cfg,
      accountId: params.accountId,
    }) > 0
  );
}

export function resolveStaffPauseEnd(params: {
  pauseMinutes: number;
  sentAtMs?: number;
  now?: number;
}): number | undefined {
  if (params.pauseMinutes <= 0) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const startedAt = Math.min(now, params.sentAtMs ?? now);
  const pauseEndsAt = startedAt + params.pauseMinutes * 60_000;
  return pauseEndsAt > now ? pauseEndsAt : undefined;
}

export async function recordStaffMessage(params: {
  accountId: string;
  chat: string;
  pauseMinutes: number;
  sentAtMs?: number;
  now?: number;
}): Promise<number | undefined> {
  const pauseEndsAt = resolveStaffPauseEnd(params);
  if (pauseEndsAt === undefined) {
    return undefined;
  }
  return recordStaffPauseEnd({ ...params, pauseEndsAt });
}

export async function recordStaffPauseEnd(params: {
  accountId: string;
  chat: string;
  pauseEndsAt: number;
  now?: number;
}): Promise<number> {
  await loadStaffPauses();
  const now = params.now ?? Date.now();
  for (const [key, pauseEndsAt] of pauseEndsAtByChat) {
    if (pauseEndsAt + LONGEST_DURABLE_REPLAY_DELAY_MS <= now) {
      pauseEndsAtByChat.delete(key);
    }
  }
  const chatKey = buildChatRecordKey(params);
  const pauseEndsAt = extendPauseEnd(chatKey, params.pauseEndsAt);
  await settleWithinStoreWait(async () => {
    const storedPauseEndsAt = await storeStaffPauseEnd({ chatKey, pauseEndsAt });
    extendPauseEnd(chatKey, storedPauseEndsAt ?? pauseEndsAt);
  });
  return extendPauseEnd(chatKey, pauseEndsAt);
}

export async function getActiveStaffPauseEnd(params: {
  accountId: string;
  chat: string;
  receivedAtMs: number;
}): Promise<number | undefined> {
  await loadStaffPauses();
  const pauseEndsAt = pauseEndsAtByChat.get(buildChatRecordKey(params));
  return pauseEndsAt !== undefined && params.receivedAtMs < pauseEndsAt ? pauseEndsAt : undefined;
}

function buildMessageKey(params: { accountId: string; chat: string; messageId: string }): string {
  return `${params.accountId}:${params.chat}:${params.messageId}`;
}

export function rememberOwnSend(params: {
  accountId: string;
  chat: string;
  messageId: string;
  pauseMinutes: number;
  now?: number;
}): void {
  const now = params.now ?? Date.now();
  for (const [key, expiresAt] of ownSendExpiresAtByMessage) {
    if (expiresAt <= now) {
      ownSendExpiresAtByMessage.delete(key);
    }
  }
  ownSendExpiresAtByMessage.set(buildMessageKey(params), now + params.pauseMinutes * 60_000);
}

export function isRememberedOwnSend(params: {
  accountId: string;
  chat: string;
  messageId: string;
  now?: number;
}): boolean {
  const expiresAt = ownSendExpiresAtByMessage.get(buildMessageKey(params));
  return expiresAt !== undefined && expiresAt > (params.now ?? Date.now());
}

export function describeStaffPause(params: {
  pauseMinutes: number;
  pauseEndsAt: number | undefined;
}): string {
  if (params.pauseMinutes <= 0) {
    return "pause=off";
  }
  if (params.pauseEndsAt === undefined) {
    return `pause=${params.pauseMinutes} not started, message is older than the pause`;
  }
  return `pause=${params.pauseMinutes} pause until ${new Date(params.pauseEndsAt).toISOString()}`;
}

export function maskChatForLog(chat: string): string {
  return `***${chat.replace(/\D/g, "").slice(-3)}`;
}

export function resetStaffPauses(): void {
  pauseEndsAtByChat.clear();
  ownSendExpiresAtByMessage.clear();
  loadedPauseSources.clear();
  storedPausesLoad = undefined;
  resetStateStoreWarning();
}
