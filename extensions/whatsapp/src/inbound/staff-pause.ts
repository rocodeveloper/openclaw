import { createHash } from "node:crypto";
import { DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS as LONGEST_DURABLE_REPLAY_DELAY_MS } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { extractErrorCode, readErrorName } from "openclaw/plugin-sdk/error-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { resolveMergedWhatsAppAccountConfig } from "../account-config.js";
import { getOptionalWhatsAppRuntime } from "../runtime.js";
import { readStoredStaffPauses, storeStaffPauseEnd } from "./staff-pause-store.js";

const STAFF_PAUSE_STORE_WAIT_MS = 2_000;

const pauseEndsAtByChat = new Map<string, number>();
const ownSendExpiresAtByMessage = new Map<string, number>();
let storedPausesLoaded = false;
let storedPausesLoad: Promise<void> | undefined;
let storeFailureReported = false;

const warnStoreFailure = createPluginStateErrorReporter(
  getOptionalWhatsAppRuntime,
  "whatsapp",
  "staff-pause-state",
  "WhatsApp persistent staff pause state failed",
  (error) => ({ name: readErrorName(error), code: extractErrorCode(error) }),
);

function reportStoreFailureOnce(error: unknown): void {
  if (!storeFailureReported) {
    storeFailureReported = true;
    warnStoreFailure(error);
  }
}

function throwStoreWaitExpired(): never {
  throw Object.assign(new Error("staff pause store did not answer in time"), {
    name: "TimeoutError",
    code: "ETIMEDOUT",
  });
}

async function settleWithinStoreWait(operation: () => Promise<void>): Promise<void> {
  try {
    await raceWithTimeout(operation, STAFF_PAUSE_STORE_WAIT_MS, throwStoreWaitExpired);
  } catch (error) {
    reportStoreFailureOnce(error);
  }
}

async function mergeStoredPauses(): Promise<void> {
  for (const [chatKey, pauseEndsAt] of await readStoredStaffPauses()) {
    extendPauseEnd(chatKey, pauseEndsAt);
  }
  storedPausesLoaded = true;
}

async function loadStaffPauses(): Promise<void> {
  if (storedPausesLoaded) {
    return;
  }
  if (!storedPausesLoad) {
    storedPausesLoad = settleWithinStoreWait(mergeStoredPauses).finally(() => {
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

function buildChatKey(params: { accountId: string; chat: string }): string {
  return createHash("sha256").update(`${params.accountId}\n${params.chat}`).digest("hex");
}

export function resolveStaffPauseMinutes(params: {
  cfg: OpenClawConfig;
  accountId: string;
}): number {
  const minutes = resolveMergedWhatsAppAccountConfig(params).staffPause?.minutes;
  return typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0 ? minutes : 0;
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
  const chatKey = buildChatKey(params);
  const pauseEndsAt = extendPauseEnd(chatKey, params.pauseEndsAt);
  await settleWithinStoreWait(async () => {
    const storedPauseEndsAt = await storeStaffPauseEnd({
      chatKey,
      pauseEndsAt,
      ttlMs: Math.ceil(pauseEndsAt + LONGEST_DURABLE_REPLAY_DELAY_MS - now),
    });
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
  const pauseEndsAt = pauseEndsAtByChat.get(buildChatKey(params));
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
  storedPausesLoaded = false;
  storedPausesLoad = undefined;
  storeFailureReported = false;
}
