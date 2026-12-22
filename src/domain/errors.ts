export type ErrorCode =
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "OUTSIDE_OPENING_HOURS"
  | "START_IN_PAST"
  | "NO_CAPACITY"
  | "VEHICLE_ALREADY_BOOKED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ALREADY_CANCELLED"
  | "TOO_MUCH_CONTENTION";

/** A business outcome the API layer maps to an HTTP status. */
export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DomainError";
  }
}
