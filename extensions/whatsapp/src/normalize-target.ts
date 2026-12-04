import { normalizeE164 } from "openclaw/plugin-sdk/account-resolution";
import { formatNormalizedAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import { uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";

const WHATSAPP_USER_JID_RE = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/i;
const WHATSAPP_LEGACY_USER_JID_RE = /^(\d+)@c\.us$/i;
const WHATSAPP_LID_RE = /^(\d+)@lid$/i;
const NON_WHATSAPP_PROVIDER_PREFIX_RE = /^[a-z][a-z0-9-]*:/i;
const WHATSAPP_NEWSLETTER_JID_RE = /^([0-9]+)@newsletter$/i;
const E164_PHONE_RE = /^\+[1-9]\d{6,14}$/;
const CANONICAL_PEER_ID_RE = /^\+\d+$/;
const PHONE_INPUT_RE = /^\+?[\d\s().-]+$/;

function stripWhatsAppTargetPrefixes(value: string): string {
  let candidate = value.trim();
  for (;;) {
    const before = candidate;
    candidate = candidate.replace(/^whatsapp:/i, "").trim();
    if (candidate === before) {
      return candidate;
    }
  }
}

function normalizeWhatsAppGroupJid(candidate: string): string | null {
  const match = /^(\d+(?:-\d+)*)@g\.us$/i.exec(candidate.replace(/^group:/i, "").trim());
  return match ? `${match[1]}@g.us` : null;
}

export function isWhatsAppGroupJid(value: string): boolean {
  return normalizeWhatsAppGroupJid(stripWhatsAppTargetPrefixes(value)) !== null;
}

export function isWhatsAppNewsletterJid(value: string): boolean {
  const candidate = stripWhatsAppTargetPrefixes(value);
  return WHATSAPP_NEWSLETTER_JID_RE.test(candidate);
}

export function isWhatsAppE164Phone(value: string): boolean {
  return E164_PHONE_RE.test(value);
}

export function parseWhatsAppE164Phone(value: string): string | null {
  const trimmed = value.trim();
  if (!PHONE_INPUT_RE.test(trimmed)) {
    return null;
  }
  const normalized = normalizeE164(trimmed);
  return isWhatsAppE164Phone(normalized) ? normalized : null;
}

export function isWhatsAppUserTarget(value: string): boolean {
  return extractUserJidPhone(stripWhatsAppTargetPrefixes(value)) !== null;
}

function extractUserJidPhone(jid: string): string | null {
  return (
    (jid.match(WHATSAPP_USER_JID_RE) ??
      jid.match(WHATSAPP_LEGACY_USER_JID_RE) ??
      jid.match(WHATSAPP_LID_RE))?.[1] ?? null
  );
}

export function normalizeWhatsAppTarget(value: string): string | null {
  return normalizeWhatsAppTargetWithLidForm(value, (lid) => `${lid}@lid`);
}

export function normalizeWhatsAppPeerId(value: string): string | null {
  const candidate = stripWhatsAppTargetPrefixes(value);
  if (CANONICAL_PEER_ID_RE.test(candidate)) {
    return candidate;
  }
  return normalizeWhatsAppTargetWithLidForm(candidate, (lid) => `+${lid}`);
}

function normalizeWhatsAppTargetWithLidForm(
  value: string,
  formatLid: (lid: string) => string,
): string | null {
  const candidate = stripWhatsAppTargetPrefixes(value);
  if (!candidate) {
    return null;
  }
  const groupJid = normalizeWhatsAppGroupJid(candidate);
  if (groupJid) {
    return groupJid;
  }
  const newsletterMatch = candidate.match(WHATSAPP_NEWSLETTER_JID_RE);
  if (newsletterMatch) {
    return `${newsletterMatch[1]}@newsletter`;
  }
  const lid = candidate.match(WHATSAPP_LID_RE)?.[1];
  if (lid) {
    return formatLid(lid);
  }
  const phone = extractUserJidPhone(candidate);
  if (phone) {
    return parseWhatsAppE164Phone(phone);
  }
  if (candidate.includes("@")) {
    return null;
  }
  if (NON_WHATSAPP_PROVIDER_PREFIX_RE.test(candidate)) {
    return null;
  }
  return parseWhatsAppE164Phone(candidate);
}

export function normalizeWhatsAppMessagingTarget(raw: string): string | undefined {
  return normalizeWhatsAppTarget(raw) ?? undefined;
}

export function normalizeWhatsAppAllowFromEntries(allowFrom: Array<string | number>): string[] {
  return uniqueStrings(
    formatNormalizedAllowFromEntries({
      allowFrom,
      normalizeEntry: normalizeWhatsAppAllowFromEntry,
    }),
  );
}

export function normalizeWhatsAppAllowFromEntry(entry: string): string | null {
  if (entry === "*") {
    return entry;
  }
  const normalized = normalizeWhatsAppTarget(entry);
  if (!normalized) {
    return null;
  }
  return normalized.replace(/^\+/, "").replace(/@lid$/, "");
}

export function looksLikeWhatsAppTargetId(raw: string): boolean {
  const trimmed = raw.trim();
  return /^whatsapp:/i.test(trimmed) || normalizeWhatsAppTarget(trimmed) !== null;
}
