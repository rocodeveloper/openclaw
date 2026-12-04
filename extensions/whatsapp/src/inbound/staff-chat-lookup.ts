import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { isWhatsAppE164Phone } from "../normalize-target.js";

const CHAT_LOOKUP_WAIT_MS = 2_000;
export const LID_JID_RE = /@(?:lid|hosted\.lid)$/;
const PHONE_JID_RE = /^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|hosted)$/;

export function readPhoneJid(jid: string | null | undefined): string | undefined {
  if (!jid) {
    return undefined;
  }
  const digits = PHONE_JID_RE.exec(jid)?.[1];
  return digits !== undefined && isWhatsAppE164Phone(`+${digits}`) ? jid : undefined;
}

export class StaffChatLookupPendingError extends Error {
  readonly code = "WHATSAPP_STAFF_CHAT_LOOKUP_PENDING";

  constructor() {
    super("WhatsApp staff message chat lookup did not answer in time; the message will be retried");
    this.name = "StaffChatLookupPendingError";
  }
}

export function withinChatLookupWait<T>(lookup: () => Promise<T>, fallback: T): Promise<T> {
  return raceWithTimeout(lookup, CHAT_LOOKUP_WAIT_MS, () => fallback);
}

const unresolvedStaffMessagesByAccount = new Map<string, Map<string, number>>();

export function resetUnresolvedStaffMessages(): void {
  unresolvedStaffMessagesByAccount.clear();
}

export function unresolvedStaffMessagesOf(accountId: string): Map<string, number> {
  const messages = unresolvedStaffMessagesByAccount.get(accountId) ?? new Map<string, number>();
  unresolvedStaffMessagesByAccount.set(accountId, messages);
  return messages;
}

export function hasUnresolvedStaffMessage(messages: Map<string, number>, now: number): boolean {
  for (const [messageId, expiresAt] of messages) {
    if (expiresAt <= now) {
      messages.delete(messageId);
    }
  }
  return messages.size > 0;
}
