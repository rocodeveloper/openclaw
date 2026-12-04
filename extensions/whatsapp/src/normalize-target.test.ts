import { describe, expect, it } from "vitest";
import { normalizeWhatsAppTarget } from "./normalize-target.js";
import { resolveWhatsAppOutboundTarget } from "./resolve-outbound-target.js";

describe("WhatsApp phone target validation", () => {
  it.each([
    { name: "a phone with a leading zero", target: "+0001134960123" },
    { name: "a phone with six digits", target: "+441134" },
    { name: "a phone with sixteen digits", target: "+4411349601234567" },
    { name: "a user JID with a leading zero", target: "0001134960123@s.whatsapp.net" },
    { name: "a phone with a letter", target: "+441134960123x4" },
    { name: "a phone with unsupported punctuation", target: "+44*1134960123" },
  ])("refuses $name as an outbound target", ({ target }) => {
    expect(normalizeWhatsAppTarget(target)).toBeNull();
    expect(
      resolveWhatsAppOutboundTarget({ to: target, allowFrom: ["*"], mode: "explicit" }),
    ).toMatchObject({ ok: false });
  });

  it("accepts E.164 phones of 7 and 15 digits and a LID that is not E.164 shaped", () => {
    expect(normalizeWhatsAppTarget("whatsapp:+44 113 496 0123")).toBe("+441134960123");
    expect(normalizeWhatsAppTarget("+4411349")).toBe("+4411349");
    expect(normalizeWhatsAppTarget("+441134960123456")).toBe("+441134960123456");
    expect(normalizeWhatsAppTarget("12345@lid")).toBe("12345@lid");
    expect(
      resolveWhatsAppOutboundTarget({
        to: "12345@lid",
        allowFrom: ["12345@lid"],
        mode: "explicit",
      }),
    ).toEqual({ ok: true, to: "12345@lid" });
  });
});
