import { createHash } from "node:crypto";
import { DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppConfigSchema } from "../../config-api.js";
import { claimStoredHandover } from "./message-records.js";
import {
  describeStaffPause,
  getActiveStaffPauseEnd,
  isRememberedOwnSend,
  maskChatForLog,
  recordStaffMessage,
  recordStaffPauseEnd,
  rememberOwnSend,
  resetStaffPauses,
  resolveStaffPauseMinutes,
} from "./staff-pause.js";

const whatsAppRuntimeStore = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "whatsapp",
  errorMessage: "WhatsApp runtime not initialized",
});

const chat = { accountId: "acct-a", chat: "+15550001234" };
const pauseMinutes = 30;
const pauseMs = pauseMinutes * 60_000;
const now = Date.UTC(2026, 9, 5, 12, 0, 0);

function chatKeyOf(params: { accountId: string; chat: string }): string {
  return createHash("sha256").update(`${params.accountId}\n${params.chat}`).digest("hex");
}

function parseConfig(whatsapp: unknown): OpenClawConfig {
  return { channels: { whatsapp: WhatsAppConfigSchema.parse(whatsapp) } } as OpenClawConfig;
}

describe("WhatsApp staff pause config", () => {
  it("is off when the key is absent", () => {
    const cfg = parseConfig({ accounts: { "acct-a": {} } });

    expect(resolveStaffPauseMinutes({ cfg, accountId: "acct-a" })).toBe(0);
  });

  it("is off when the account value is 0", () => {
    const cfg = parseConfig({ accounts: { "acct-a": { staffPause: { minutes: 0 } } } });

    expect(resolveStaffPauseMinutes({ cfg, accountId: "acct-a" })).toBe(0);
  });

  it("uses the account value", () => {
    const cfg = parseConfig({ accounts: { "acct-a": { staffPause: { minutes: 45 } } } });

    expect(resolveStaffPauseMinutes({ cfg, accountId: "acct-a" })).toBe(45);
  });

  it("inherits the channel default", () => {
    const cfg = parseConfig({
      staffPause: { minutes: 20 },
      accounts: { "acct-a": {}, default: {} },
    });

    expect(resolveStaffPauseMinutes({ cfg, accountId: "acct-a" })).toBe(20);
    expect(resolveStaffPauseMinutes({ cfg, accountId: "default" })).toBe(20);
  });

  it("lets an account override the channel default", () => {
    const cfg = parseConfig({
      staffPause: { minutes: 20 },
      accounts: { "acct-a": { staffPause: { minutes: 5 } }, quiet: { staffPause: { minutes: 0 } } },
    });

    expect(resolveStaffPauseMinutes({ cfg, accountId: "acct-a" })).toBe(5);
    expect(resolveStaffPauseMinutes({ cfg, accountId: "quiet" })).toBe(0);
  });

  it("is off when no WhatsApp config exists", () => {
    expect(resolveStaffPauseMinutes({ cfg: {} as OpenClawConfig, accountId: "acct-a" })).toBe(0);
  });
});

describe("WhatsApp staff pause", () => {
  beforeEach(() => {
    whatsAppRuntimeStore.clearRuntime();
    resetStaffPauses();
  });

  it("pauses the chat for the configured minutes after a staff message", async () => {
    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now });

    expect(pauseEndsAt).toBe(now + pauseMs);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(pauseEndsAt);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + pauseMs - 1 })).toBe(
      pauseEndsAt,
    );
  });

  it("uses a different configured value", async () => {
    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes: 2, now });

    expect(pauseEndsAt).toBe(now + 2 * 60_000);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 2 * 60_000 })).toBe(
      undefined,
    );
  });

  it("does not pause when the configured value is 0", async () => {
    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes: 0, now });

    expect(pauseEndsAt).toBe(undefined);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now })).toBe(undefined);
  });

  it("ends the pause when the duration has passed", async () => {
    await recordStaffMessage({ ...chat, pauseMinutes, now });

    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + pauseMs })).toBe(undefined);
  });

  it("moves the end forward with each further staff message", async () => {
    await recordStaffMessage({ ...chat, pauseMinutes, now });
    const later = now + 10 * 60_000;

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now: later });

    expect(pauseEndsAt).toBe(later + pauseMs);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + pauseMs + 1 })).toBe(
      pauseEndsAt,
    );
  });

  it("keeps other chats and other accounts unpaused", async () => {
    await recordStaffMessage({ ...chat, pauseMinutes, now });

    expect(await getActiveStaffPauseEnd({ ...chat, chat: "+15550009999", receivedAtMs: now })).toBe(
      undefined,
    );
    expect(await getActiveStaffPauseEnd({ ...chat, accountId: "default", receivedAtMs: now })).toBe(
      undefined,
    );
  });

  it("counts the pause from the time the staff message was sent", async () => {
    const sentAtMs = now - 10 * 60_000;

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, sentAtMs, now });

    expect(pauseEndsAt).toBe(sentAtMs + pauseMs);
  });

  it("ignores a staff message that is older than the pause duration", async () => {
    const pauseEndsAt = await recordStaffMessage({
      ...chat,
      pauseMinutes,
      sentAtMs: now - pauseMs,
      now,
    });

    expect(pauseEndsAt).toBe(undefined);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now })).toBe(undefined);
  });

  it("does not shorten an active pause when an older staff message arrives late", async () => {
    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now });

    await recordStaffMessage({ ...chat, pauseMinutes, sentAtMs: now - 5 * 60_000, now: now + 1 });

    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 2 })).toBe(pauseEndsAt);
  });

  it("keeps an ended pause for messages received before its end, and forgets it once the durable replay window after the end has passed", async () => {
    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now });
    const otherChat = { ...chat, chat: "+15550009999" };
    const replayWindowMs = DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS;

    await recordStaffMessage({
      ...otherChat,
      pauseMinutes,
      now: now + pauseMs + replayWindowMs - 1,
    });
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(pauseEndsAt);

    await recordStaffMessage({ ...otherChat, pauseMinutes, now: now + pauseMs + replayWindowMs });
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(undefined);
  });

  it("describes the pause for the log line", () => {
    expect(describeStaffPause({ pauseMinutes: 0, pauseEndsAt: undefined })).toBe("pause=off");
    expect(describeStaffPause({ pauseMinutes: 30, pauseEndsAt: now })).toBe(
      "pause=30 pause until 2026-10-05T12:00:00.000Z",
    );
    expect(describeStaffPause({ pauseMinutes: 30, pauseEndsAt: undefined })).toBe(
      "pause=30 not started, message is older than the pause",
    );
  });

  it("masks a chat to its last three digits", () => {
    expect(maskChatForLog("+15550001234")).toBe("***234");
    expect(maskChatForLog("15550001234@s.whatsapp.net")).toBe("***234");
  });

  it("remembers a claimed own send for the pause length, for that message of that chat and account only", () => {
    const message = { ...chat, messageId: "template-1" };

    rememberOwnSend({ ...message, pauseMinutes, now });

    expect(isRememberedOwnSend({ ...message, now: now + pauseMs - 1 })).toBe(true);
    expect(isRememberedOwnSend({ ...message, now: now + pauseMs })).toBe(false);
    expect(isRememberedOwnSend({ ...message, messageId: "template-2", now })).toBe(false);
    expect(isRememberedOwnSend({ ...message, chat: "+15550009999", now })).toBe(false);
    expect(isRememberedOwnSend({ ...message, accountId: "default", now })).toBe(false);
  });
});

describe("WhatsApp staff pause when its store is not usable", () => {
  type StoredRow = { key: string; value: unknown };
  type StoreStub = {
    entries: () => Promise<StoredRow[]>;
    observe: (key: string) => Promise<{ value: unknown; comparison: string }>;
    compareAndApply: (
      key: string,
      comparison: string,
      intent: { value?: unknown; ttlMs?: number },
    ) => Promise<{ status: string; current?: { value: unknown; comparison: string } }>;
  };

  const emptyRow = async () => ({ value: undefined, comparison: "empty" });
  function writeTo(rows: StoredRow[]): StoreStub["compareAndApply"] {
    return async (key, _comparison, intent) => {
      rows.push({ key, value: intent.value });
      return { status: "applied" };
    };
  }

  const otherChat = { ...chat, chat: "+441134960002" };
  const storeFailure = Object.assign(new Error(`row of ${chat.chat} is broken`), {
    name: "PluginStateStoreError",
    code: "PLUGIN_STATE_READ_FAILED",
  });
  const never = () => new Promise<never>(() => {});

  function useStore(openKeyedStore: (options: { namespace: string }) => StoreStub) {
    const warn = vi.fn();
    whatsAppRuntimeStore.setRuntime({
      state: {
        openKeyedStore: (options: { namespace: string }) =>
          options.namespace === "whatsapp.staff-decisions"
            ? { entries: async () => [] }
            : openKeyedStore(options),
      },
      logging: { getChildLogger: () => ({ warn }) },
    } as never);
    return warn;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now });
    resetStaffPauses();
  });

  afterEach(() => {
    vi.useRealTimers();
    whatsAppRuntimeStore.clearRuntime();
    resetStaffPauses();
  });

  it.each<{ name: string; openKeyedStore: () => StoreStub }>([
    {
      name: "cannot be opened",
      openKeyedStore: () => {
        throw storeFailure;
      },
    },
    {
      name: "refuses each read and write",
      openKeyedStore: () => ({
        entries: async () => {
          throw storeFailure;
        },
        observe: async () => {
          throw storeFailure;
        },
        compareAndApply: async () => {
          throw storeFailure;
        },
      }),
    },
  ])("keeps the pause in memory with one warning when the store $name", async (store) => {
    const warn = useStore(store.openKeyedStore);

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now });
    await recordStaffMessage({ ...otherChat, pauseMinutes, now });

    expect(pauseEndsAt).toBe(now + pauseMs);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(now + pauseMs);
    expect(warn.mock.calls).toEqual([
      [
        "WhatsApp persistent staff pause state failed",
        { name: "PluginStateStoreError", code: "PLUGIN_STATE_READ_FAILED" },
      ],
    ]);
  });

  it("keeps the pause in memory when the store has no conditional write", async () => {
    const warn = useStore(
      () => ({ entries: async () => [], lookup: async () => undefined }) as unknown as StoreStub,
    );

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes, now });

    expect(pauseEndsAt).toBe(now + pauseMs);
    expect(warn.mock.calls).toEqual([
      [
        "WhatsApp persistent staff pause state failed",
        { name: "PluginStateStoreError", code: "PLUGIN_STATE_UNSUPPORTED" },
      ],
    ]);
  });

  it("stores no pause that has ended", async () => {
    const storedRows: StoredRow[] = [];
    useStore(() => ({
      entries: async () => [],
      observe: emptyRow,
      compareAndApply: writeTo(storedRows),
    }));

    await recordStaffPauseEnd({ ...chat, pauseEndsAt: now + 1 });
    await recordStaffPauseEnd({ ...otherChat, pauseEndsAt: now });

    expect(storedRows.map((row) => row.value)).toEqual([now + 1]);
  });

  it.each([
    { name: "keeps the time the read took off the row lifetime", observedAfterMs: 10 * 60_000 },
    { name: "writes no row when the pause ended during the read", observedAfterMs: pauseMs },
  ])("computes the row lifetime right before each write: $name", async (row) => {
    const writes: Array<{ value: unknown; ttlMs?: number }> = [];
    useStore(() => ({
      entries: async () => [],
      observe: async () => {
        vi.setSystemTime(now + row.observedAfterMs);
        return { value: undefined, comparison: "empty" };
      },
      compareAndApply: async (_key, _comparison, intent) => {
        writes.push({ value: intent.value, ttlMs: intent.ttlMs });
        return { status: "applied" };
      },
    }));

    await recordStaffPauseEnd({ ...chat, pauseEndsAt: now + pauseMs });

    expect(writes).toEqual(
      row.observedAfterMs < pauseMs
        ? [{ value: now + pauseMs, ttlMs: pauseMs - row.observedAfterMs }]
        : [],
    );
  });

  it("reads the stored pauses once a runtime is set after a read without one", async () => {
    whatsAppRuntimeStore.clearRuntime();
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(undefined);
    useStore(() => ({
      entries: async () => [{ key: chatKeyOf(chat), value: now + pauseMs }],
      observe: emptyRow,
      compareAndApply: writeTo([]),
    }));

    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(now + pauseMs);
  });

  it("logs one warning when the pause store and the message store both fail", async () => {
    const warn = vi.fn();
    whatsAppRuntimeStore.setRuntime({
      state: {
        openKeyedStore: () => {
          throw storeFailure;
        },
      },
      logging: { getChildLogger: () => ({ warn }) },
    } as never);

    await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    await claimStoredHandover({ accountId: chat.accountId, messageId: "guest-1" });

    expect(warn.mock.calls).toEqual([
      [
        "WhatsApp persistent staff pause state failed",
        { name: "PluginStateStoreError", code: "PLUGIN_STATE_READ_FAILED" },
      ],
    ]);
  });

  it.each([
    {
      failedNamespace: "whatsapp.staff-pauses",
      readableNamespace: "whatsapp.staff-decisions",
      readableChat: otherChat,
      failedChat: chat,
    },
    {
      failedNamespace: "whatsapp.staff-decisions",
      readableNamespace: "whatsapp.staff-pauses",
      readableChat: chat,
      failedChat: otherChat,
    },
  ])(
    "uses the stored pauses at once when $failedNamespace cannot be read and reads only that one again",
    async ({ failedNamespace, readableNamespace, readableChat, failedChat }) => {
      const rowsByNamespace: Record<string, StoredRow[]> = {
        "whatsapp.staff-pauses": [{ key: chatKeyOf(chat), value: now + pauseMs }],
        "whatsapp.staff-decisions": [
          {
            key: "staff-decision-1",
            value: { pauseEndsAt: now + pauseMs, chatKey: chatKeyOf(otherChat) },
          },
        ],
      };
      const reads: Record<string, number> = {};
      whatsAppRuntimeStore.setRuntime({
        state: {
          openKeyedStore: ({ namespace }: { namespace: string }) => ({
            entries: async () => {
              reads[namespace] = (reads[namespace] ?? 0) + 1;
              if (namespace === failedNamespace && reads[namespace] === 1) {
                throw storeFailure;
              }
              return rowsByNamespace[namespace] ?? [];
            },
            observe: emptyRow,
            compareAndApply: writeTo([]),
          }),
        },
        logging: { getChildLogger: () => ({ warn: vi.fn() }) },
      } as never);

      const readablePauseEnd = await getActiveStaffPauseEnd({
        ...readableChat,
        receivedAtMs: now + 1,
      });
      const failedPauseEnd = await getActiveStaffPauseEnd({ ...failedChat, receivedAtMs: now + 1 });
      await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });

      expect([readablePauseEnd, failedPauseEnd]).toEqual([now + pauseMs, now + pauseMs]);
      expect(reads).toEqual({ [failedNamespace]: 2, [readableNamespace]: 1 });
    },
  );

  it("keeps and uses a later stored pause end when the stored pauses could not be read", async () => {
    const storedRows: StoredRow[] = [];
    useStore(() => ({
      entries: async () => {
        throw storeFailure;
      },
      observe: async () => ({ value: now + pauseMs, comparison: "thirty-minutes" }),
      compareAndApply: writeTo(storedRows),
    }));

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes: 5, now });

    expect(storedRows).toEqual([]);
    expect(pauseEndsAt).toBe(now + pauseMs);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 10 * 60_000 })).toBe(
      now + pauseMs,
    );
  });

  it.each([
    {
      name: "keeps a later end that another write stored first",
      pauseMinutes: 5,
      otherWriteEnd: now + pauseMs,
      writes: [{ comparison: "empty", value: now + 5 * 60_000 }],
    },
    {
      name: "writes again over an earlier end that another write stored first",
      pauseMinutes: 30,
      otherWriteEnd: now + 5 * 60_000,
      writes: [
        { comparison: "empty", value: now + pauseMs },
        { comparison: "other-write", value: now + pauseMs },
      ],
    },
  ])("writes a pause end only over the row it observed and $name", async (row) => {
    const writes: Array<{ comparison: string; value: unknown }> = [];
    useStore(() => ({
      entries: async () => [],
      observe: emptyRow,
      compareAndApply: async (_key, comparison, intent) => {
        writes.push({ comparison, value: intent.value });
        return comparison === "empty"
          ? { status: "conflict", current: { value: row.otherWriteEnd, comparison: "other-write" } }
          : { status: "applied" };
      },
    }));

    const pauseEndsAt = await recordStaffMessage({ ...chat, pauseMinutes: row.pauseMinutes, now });

    expect(writes).toEqual(row.writes);
    expect(pauseEndsAt).toBe(now + pauseMs);
  });

  it("reads the stored pauses again after a read that did not answer in time, and a late failure of that read does not end the next one", async () => {
    const reads: Array<{ answer: (rows: StoredRow[]) => void; fail: (error: unknown) => void }> =
      [];
    const entries = vi.fn(
      () =>
        new Promise<StoredRow[]>((resolve, reject) => {
          reads.push({ answer: resolve, fail: reject });
        }),
    );
    useStore(() => ({ entries, observe: emptyRow, compareAndApply: writeTo([]) }));
    const pausedRow = { value: now + pauseMs };

    const firstRead = getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await firstRead).toBe(undefined);
    const secondRead = getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    await vi.advanceTimersByTimeAsync(0);
    reads[0]?.fail(storeFailure);
    await vi.advanceTimersByTimeAsync(0);
    const readDuringSecondLoad = getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    reads[1]?.answer([{ ...pausedRow, key: chatKeyOf(chat) }]);

    expect(await secondRead).toBe(now + pauseMs);
    expect(await readDuringSecondLoad).toBe(now + pauseMs);
    expect(entries).toHaveBeenCalledTimes(2);
  });

  it("waits at most 2000 ms for a read and for a write that never answer", async () => {
    const warn = useStore(() => ({ entries: never, observe: never, compareAndApply: never }));
    const recorded = recordStaffMessage({ ...chat, pauseMinutes, now });

    await vi.advanceTimersByTimeAsync(2_000);
    const readDuringWrite = getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    const pauseEndDuringWrite = await readDuringWrite;

    expect(pauseEndDuringWrite).toBe(now + pauseMs);
    expect(await recorded).toBe(now + pauseMs);
    expect(warn.mock.calls).toEqual([
      ["WhatsApp persistent staff pause state failed", { name: "TimeoutError", code: "ETIMEDOUT" }],
    ]);
  });

  it("restores the pauses of a read that answers after the wait, without rows that hold no pause end", async () => {
    const storedRows: StoredRow[] = [];
    useStore(() => ({
      entries: async () => [],
      observe: emptyRow,
      compareAndApply: async (key, _comparison, intent) => {
        storedRows.push({
          key,
          value: storedRows.length === 0 ? String(intent.value) : intent.value,
        });
        return { status: "applied" };
      },
    }));
    await recordStaffMessage({ ...otherChat, pauseMinutes, now });
    await recordStaffMessage({ ...chat, pauseMinutes, now });
    resetStaffPauses();
    let answerRead: (rows: StoredRow[]) => void = () => {};
    useStore(() => ({
      entries: () =>
        new Promise((resolve) => {
          answerRead = resolve;
        }),
      observe: emptyRow,
      compareAndApply: writeTo([]),
    }));

    const readDuringWait = getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    const pauseEndAfterWait = await readDuringWait;
    answerRead(storedRows);
    await vi.advanceTimersByTimeAsync(0);

    expect(pauseEndAfterWait).toBe(undefined);
    expect(await getActiveStaffPauseEnd({ ...chat, receivedAtMs: now + 1 })).toBe(now + pauseMs);
    expect(await getActiveStaffPauseEnd({ ...otherChat, receivedAtMs: now + 1 })).toBe(undefined);
  });
});
