import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";

const STAFF_PAUSE_STORE_OPTIONS = {
  namespace: "whatsapp.staff-pauses",
  maxEntries: 10_000,
  overflowPolicy: "reject-new",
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

function throwConditionalWriteMissing(): never {
  throw Object.assign(new Error("staff pause store has no conditional write"), {
    name: "PluginStateStoreError",
    code: "PLUGIN_STATE_UNSUPPORTED",
  });
}

export async function storeStaffPauseEnd(params: {
  chatKey: string;
  pauseEndsAt: number;
  ttlMs: number;
}): Promise<number | undefined> {
  const store = params.ttlMs > 0 ? openStaffPauseStore() : undefined;
  if (!store) {
    return undefined;
  }
  if (!store.observe || !store.compareAndApply) {
    throwConditionalWriteMissing();
  }
  let observed = await store.observe(params.chatKey);
  while (typeof observed.value !== "number" || observed.value < params.pauseEndsAt) {
    const result = await store.compareAndApply(params.chatKey, observed.comparison, {
      operation: "update",
      action: "set",
      value: params.pauseEndsAt,
      ttlMs: params.ttlMs,
    });
    if (result.status !== "conflict") {
      return params.pauseEndsAt;
    }
    observed = result.current;
  }
  return observed.value;
}
