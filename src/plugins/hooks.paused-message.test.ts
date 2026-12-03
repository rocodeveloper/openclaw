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

  it.each([
    { name: "logs", hookName: "paused_message", catchErrors: true },
    { name: "throws", hookName: "paused_message", catchErrors: false },
    { name: "logs", hookName: "staff_message", catchErrors: true },
    { name: "throws", hookName: "staff_message", catchErrors: false },
  ] as const)(
    "$name a $hookName handler failure with the plugin id and without the thrown value",
    async ({ hookName, catchErrors }) => {
      const logged: string[] = [];
      const { runner } = createHookRunnerWithRegistry(
        [
          {
            pluginId: "broken",
            hookName,
            handler: async () => {
              throw new Error(`could not store ${event.content} from ${event.conversationId}`);
            },
          },
        ],
        {
          catchErrors,
          logger: { debug: () => {}, warn: () => {}, error: (message) => logged.push(message) },
        },
      );

      const run =
        hookName === "paused_message"
          ? runner.runPausedMessage(event, ctx)
          : runner.runStaffMessage(event, ctx);
      const failure = await run.then(
        () => undefined,
        (error: unknown) => error,
      );

      const reported = catchErrors ? logged : [String(failure), String((failure as Error).cause)];
      expect(reported).toEqual(
        catchErrors
          ? [`[hooks] ${hookName} handler from broken failed`]
          : [`Error: [hooks] ${hookName} handler from broken failed`, "undefined"],
      );
    },
  );
});
