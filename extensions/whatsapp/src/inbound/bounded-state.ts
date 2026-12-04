import { extractErrorCode, readErrorName } from "openclaw/plugin-sdk/error-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";

export const STATE_STORE_WAIT_MS = 2_000;

export type BoundedStateResult<T> = { settled: true; value: T } | { settled: false };

function throwStoreWaitExpired(): never {
  throw Object.assign(new Error("WhatsApp state store did not answer in time"), {
    name: "TimeoutError",
    code: "ETIMEDOUT",
  });
}

let failureReported = false;

export function createBoundedStateAccess(feature: string, warning: string) {
  const warnStoreFailure = createPluginStateErrorReporter(
    getOptionalWhatsAppRuntime,
    "whatsapp",
    feature,
    warning,
    (error) => ({ name: readErrorName(error), code: extractErrorCode(error) }),
  );
  return {
    async attempt<T>(operation: () => Promise<T>): Promise<BoundedStateResult<T>> {
      try {
        const value = await raceWithTimeout(operation, STATE_STORE_WAIT_MS, throwStoreWaitExpired);
        return { settled: true, value };
      } catch (error) {
        if (!failureReported) {
          failureReported = true;
          warnStoreFailure(error);
        }
        return { settled: false };
      }
    },
  };
}

export function resetStateStoreWarning(): void {
  failureReported = false;
}
