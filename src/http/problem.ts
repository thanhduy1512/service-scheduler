import type { ErrorCode } from "../domain/errors.js";

export const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  NOT_FOUND: 404,
  NO_CAPACITY: 409,
  VEHICLE_ALREADY_BOOKED: 409,
  ALREADY_CANCELLED: 409,
  OUTSIDE_OPENING_HOURS: 422,
  START_IN_PAST: 422,
  IDEMPOTENCY_KEY_REUSED: 422,
  TOO_MUCH_CONTENTION: 503,
};

export const PROBLEM_TYPE = "application/problem+json";
