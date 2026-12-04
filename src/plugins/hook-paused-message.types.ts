import type { PluginHookMediaFact } from "./hook-message.types.js";
import type {
  PluginHookStaffMessageContext,
  PluginHookStaffMessageEvent,
} from "./hook-staff-message.types.js";

export type PluginHookPausedMessageContent =
  | { content: string; mediaKind?: never }
  | { content?: never; mediaKind: NonNullable<PluginHookMediaFact["kind"]> };

export type PluginHookPausedMessageEvent = Required<PluginHookStaffMessageEvent> & {
  direction: "guest" | "staff";
} & PluginHookPausedMessageContent;

export type PluginHookPausedMessageContext = PluginHookStaffMessageContext;
