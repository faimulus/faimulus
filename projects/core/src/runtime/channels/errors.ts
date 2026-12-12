import { FaimulusError, type FaimulusErrorCategory } from "../../errors";

/** User-facing channel lifecycle error with a transport-neutral category. */
export class ChannelRuntimeError extends FaimulusError {
  constructor(
    message: string,
    category: Extract<
      FaimulusErrorCategory,
      "invalid-input" | "not-found" | "conflict"
    > = "invalid-input",
    code = category === "not-found"
      ? "CHANNEL_NOT_FOUND"
      : category === "conflict"
        ? "CHANNEL_CONFLICT"
        : "CHANNEL_INVALID",
    options: { cause?: unknown; details?: unknown } = {},
  ) {
    super(code, message, category, options);
    this.name = "ChannelRuntimeError";
  }
}
