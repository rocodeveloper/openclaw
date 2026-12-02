import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";

const STAFF_PAUSE_STORE_OPTIONS = {
  namespace: "whatsapp.staff-pauses",
  maxEntries: 10_000,
} satisfies OpenKeyedStoreOptions;

function openStaffPauseStore() {
  return getOptionalWhatsAppRuntime()?.state.openKeyedStore<number>(STAFF_PAUSE_STORE_OPTIONS);
}

export async function readStoredStaffPauses(): Promise<ReadonlyMap<string, number>> {
  const rows = (await openStaffPauseStore()?.entries()) ?? [];
  return new Map(
    rows.filter((row) => Number.isFinite(row.value)).map((row) => [row.key, row.value]),
  );
}

export async function storeStaffPauseEnd(params: {
  chatKey: string;
  pauseEndsAt: number;
  ttlMs: number;
}): Promise<void> {
  if (params.ttlMs <= 0) {
    return;
  }
  const store = openStaffPauseStore();
  const storedPauseEndsAt = await store?.lookup(params.chatKey);
  if (typeof storedPauseEndsAt === "number" && storedPauseEndsAt >= params.pauseEndsAt) {
    return;
  }
  await store?.register(params.chatKey, params.pauseEndsAt, { ttlMs: params.ttlMs });
}
