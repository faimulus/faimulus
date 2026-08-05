import { FaimulusError, type FaimulusErrorCategory } from "../errors";

export class FaimulusApplicationError extends FaimulusError {
  constructor(
    code: string,
    message: string,
    category:
      | "validation"
      | "not-found"
      | "conflict"
      | "authorization"
      | "internal" = "internal",
    options: { cause?: unknown; details?: unknown } = {},
  ) {
    const normalized: Record<typeof category, FaimulusErrorCategory> = {
      validation: "invalid-input",
      "not-found": "not-found",
      conflict: "conflict",
      authorization: "forbidden",
      internal: "internal",
    };
    super(code, message, normalized[category], options);
    this.name = "FaimulusApplicationError";
  }
}
