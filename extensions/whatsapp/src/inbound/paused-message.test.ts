import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  type PluginHookRegistration,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWebInboundDedupe } from "./dedupe.js";
import { handOverPausedMessage } from "./paused-message.js";

const whatsAppRuntimeStore = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "whatsapp",
  errorMessage: "WhatsApp runtime not initialized",
});

describe("handOverPausedMessage", () => {
  beforeEach(() => {
    whatsAppRuntimeStore.setRuntime({
      state: { openKeyedStore: () => ({ registerIfAbsent: async () => true }) },
    } as never);
  });

  afterEach(() => {
    whatsAppRuntimeStore.clearRuntime();
    resetGlobalHookRunner();
    resetWebInboundDedupe();
    vi.useRealTimers();
  });

  it("runs 8 handovers, holds 128 and warns without the guest or the text about each lost or slow one", async () => {
    vi.useFakeTimers();
    const releases: Array<() => void> = [];
    const registry = createEmptyPluginRegistry();
    addTestHook({
      registry,
      pluginId: "booking-identity",
      hookName: "paused_message",
      handler: (() =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        })) as PluginHookRegistration["handler"],
      timeoutMs: 60_000,
    });
    initializeGlobalHookRunner(registry);
    const warnings: string[] = [];
    for (let index = 0; index < 8 + 128 + 1; index += 1) {
      await handOverPausedMessage({
        accountId: "default",
        message: { conversation: "my private text" },
        paused: {
          kind: "paused",
          direction: "guest",
          conversationId: "+441134960001",
          messageId: `guest-${index}`,
          timestampMs: 0,
        },
        skipStaleAppend: false,
        isStaffPauseOn: () => true,
        logWarning: (message) => warnings.push(message),
      });
    }

    expect(warnings).toEqual([
      "whatsapp: paused_message plugin hook failed: queue full; dropping hook",
    ]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(releases).toHaveLength(8);
    expect(warnings).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings.slice(1)).toEqual(
      Array.from(
        { length: 8 },
        () => "whatsapp: paused_message plugin hook failed: timed out after 10000ms",
      ),
    );

    while (releases.length > 0) {
      releases.splice(0).forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
