import type { InteractionRequestSettings } from "../../workflow/contracts";

/** Defaults for runs launched directly or through webhooks. */
export const DEFAULT_INTERACTION_REQUEST_SETTINGS: InteractionRequestSettings =
  {
    private: false,
    broadcasted: false,
  };

/** Defaults for runs launched by schedules. */
export const DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS: InteractionRequestSettings =
  {
    private: false,
    broadcasted: true,
  };

/** Defaults for runs launched by channels. */
export const DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS: InteractionRequestSettings =
  {
    private: true,
    broadcasted: false,
  };

/** Parses one optional HTTP boolean header. */
export function parseInteractionBooleanHeader(
  name: string,
  value: string | string[] | undefined,
  fallback: boolean,
): { ok: true; value: boolean } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (Array.isArray(value))
    return { ok: false, message: `${name} must be provided once.` };
  if (value !== "true" && value !== "false")
    return { ok: false, message: `${name} must be either true or false.` };
  return { ok: true, value: value === "true" };
}
