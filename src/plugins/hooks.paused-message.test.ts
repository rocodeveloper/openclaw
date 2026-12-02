import { afterEach, describe, expect, it, vi } from "vitest";
import { createHookRunnerWithRegistry } from "./hooks.test-fixtures.js";

const event = {
  channel: "whatsapp",
  accountId: "rococode",
  conversationId: "+441134960001",
  messageId: "guest-1",
  timestampMs: Date.UTC(2026, 11, 1, 18, 21, 51),
  direction: "guest" as const,
  content: "mersi",
};
const ctx = { channelId: "whatsapp", accountId: "rococode", conversationId: "+441134960001" };

describe("paused_message observation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the event to each handler and stops waiting for a hanging one after 5 seconds", async () => {
    vi.useFakeTimers();
    const received: unknown[] = [];
    const { runner } = createHookRunnerWithRegistry([
      { pluginId: "stalled", hookName: "paused_message", handler: () => new Promise(() => {}) },
      {
        pluginId: "broken",
        hookName: "paused_message",
        handler: async () => {
          throw new Error("app unreachable");
        },
      },
      {
        pluginId: "booking-identity",
        hookName: "paused_message",
        handler: async (...args: unknown[]) => {
          received.push(args);
        },
      },
    ]);
    let state = "pending";
    void runner.runPausedMessage(event, ctx).then(() => {
      state = "done";
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(received).toEqual([[event, ctx]]);
    expect(state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toBe("done");
  });
});
