import { describe, expect, it } from "vitest";
import { normalizeWhatsAppTarget } from "./normalize-target.js";
import { resolveWhatsAppOutboundTarget } from "./resolve-outbound-target.js";

describe("WhatsApp phone target validation", () => {
  it.each([
    { name: "a phone with a leading zero", target: "+0001134960123" },
    { name: "a phone with six digits", target: "+441134" },
    { name: "a phone with sixteen digits", target: "+4411349601234567" },
    { name: "a user JID with a leading zero", target: "0001134960123@s.whatsapp.net" },
  ])("refuses $name as an outbound target", ({ target }) => {
    expect(normalizeWhatsAppTarget(target)).toBeNull();
    expect(
      resolveWhatsAppOutboundTarget({ to: target, allowFrom: ["*"], mode: "explicit" }),
    ).toMatchObject({ ok: false });
  });

  it("accepts an E.164 phone and a LID that is not E.164 shaped", () => {
    expect(normalizeWhatsAppTarget("whatsapp:+44 113 496 0123")).toBe("+441134960123");
    expect(normalizeWhatsAppTarget("12345@lid")).toBe("+12345");
  });
});
