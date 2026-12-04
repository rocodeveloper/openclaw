import { describe, expect, it } from "vitest";
import { normalizeWhatsAppTarget } from "./normalize-target.js";
import { resolveWhatsAppOutboundTarget } from "./resolve-outbound-target.js";

describe("WhatsApp phone target validation", () => {
  it.each([
    { name: "a phone with a leading zero", target: "+0000000000000" },
    { name: "a phone with six digits", target: "+120255" },
    { name: "a phone with sixteen digits", target: "+1234567890123456" },
    { name: "a user JID with a leading zero", target: "0000000000000@s.whatsapp.net" },
    { name: "a phone with a letter", target: "+12025550123x4" },
    { name: "a phone with unsupported punctuation", target: "+1*2025550123" },
  ])("refuses $name as an outbound target", ({ target }) => {
    expect(normalizeWhatsAppTarget(target)).toBeNull();
    expect(
      resolveWhatsAppOutboundTarget({ to: target, allowFrom: ["*"], mode: "explicit" }),
    ).toMatchObject({ ok: false });
  });

  it("accepts E.164 phones of 7 and 15 digits and a LID that is not E.164 shaped", () => {
    expect(normalizeWhatsAppTarget("whatsapp:+1 202 555 0123")).toBe("+12025550123");
    expect(normalizeWhatsAppTarget("+1202555")).toBe("+1202555");
    expect(normalizeWhatsAppTarget("+123456789012345")).toBe("+123456789012345");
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
