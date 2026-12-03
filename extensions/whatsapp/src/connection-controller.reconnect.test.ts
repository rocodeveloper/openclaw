import { describe, expect, it } from "vitest";
import { WhatsAppConnectionController } from "./connection-controller.js";

describe("WhatsAppConnectionController reconnect decisions", () => {
  it.each([
    {
      name: "a 405 client version rejection keeps retrying every five minutes past the attempt cap",
      status: 405,
      isLoggedOut: false,
      expected: { action: "retry", delayMs: 300_000, healthState: "reconnecting" },
    },
    {
      name: "another close status stops at the attempt cap",
      status: 500,
      isLoggedOut: false,
      expected: { action: "stop", healthState: "stopped" },
    },
    {
      name: "a 401 logout stays terminal",
      status: 401,
      isLoggedOut: true,
      expected: { action: "stop", healthState: "logged-out" },
    },
    {
      name: "a 440 session conflict stays terminal",
      status: 440,
      isLoggedOut: false,
      expected: { action: "stop", healthState: "conflict" },
    },
  ])("$name", async ({ status, isLoggedOut, expected }) => {
    const capped = new WhatsAppConnectionController({
      accountId: "work",
      authDir: "/tmp/wa-auth",
      verbose: false,
      keepAlive: false,
      heartbeatSeconds: 30,
      transportTimeoutMs: 60_000,
      messageTimeoutMs: 60_000,
      watchdogCheckMs: 5_000,
      reconnectPolicy: { initialMs: 250, maxMs: 1_000, factor: 2, jitter: 0, maxAttempts: 2 },
      isNonRetryableStatus: (statusCode) => statusCode === 440,
    });

    const decisions = [1, 2, 3, 4].map(() =>
      capped.resolveCloseDecision({ status, isLoggedOut, error: new Error("closed") }),
    );
    await capped.shutdown();

    expect(decisions.slice(1)).toMatchObject([expected, expected, expected]);
  });
});
