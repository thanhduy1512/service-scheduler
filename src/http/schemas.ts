import { PROBLEM_TYPE } from "./problem.js";

const uuid = { type: "string", format: "uuid" } as const;
const instant = { type: "string", format: "date-time" } as const;

const bookingBody = {
  type: "object",
  additionalProperties: false,
  required: ["dealershipId", "customerId", "vehicleId", "serviceTypeId", "startTime"],
  properties: {
    dealershipId: uuid,
    customerId: uuid,
    vehicleId: uuid,
    serviceTypeId: uuid,
    startTime: { type: "string", description: "ISO 8601 with an offset, e.g. 2027-01-11T09:00:00+01:00" },
  },
} as const;

const appointment = {
  type: "object",
  required: ["id", "dealershipId", "customerId", "vehicleId", "serviceTypeId", "technicianId", "bayId",
    "startTime", "endTime", "status"],
  properties: {
    id: uuid,
    dealershipId: uuid,
    customerId: uuid,
    vehicleId: uuid,
    serviceTypeId: uuid,
    technicianId: uuid,
    bayId: uuid,
    startTime: instant,
    endTime: instant,
    status: { type: "string", enum: ["CONFIRMED", "CANCELLED"] },
  },
} as const;

/** RFC 9457 problem details. NO_CAPACITY also says which resource is missing. */
const problem = {
  type: "object",
  required: ["type", "title", "status", "code", "requestId"],
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: { type: "integer" },
    detail: { type: "string" },
    code: { type: "string" },
    requestId: { type: "string" },
    bayAvailable: { type: "boolean" },
    technicianAvailable: { type: "boolean" },
  },
} as const;

const problems = (...statuses: number[]) =>
  Object.fromEntries(
    [...statuses, 500].map((status) => [status, { content: { [PROBLEM_TYPE]: { schema: problem } } }]),
  );

const named = {
  type: "object",
  required: ["id", "name"],
  properties: { id: uuid, name: { type: "string" } },
} as const;

const idParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;

export const schemas = {
  book: {
    summary: "Book a service appointment",
    headers: {
      type: "object",
      properties: {
        "idempotency-key": {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Repeating a request with the same key returns the first appointment",
        },
      },
    },
    body: bookingBody,
    response: {
      200: { ...appointment, description: "Replay of an earlier request with this key" },
      201: { ...appointment, description: "Appointment confirmed" },
      ...problems(400, 404, 409, 422, 503),
    },
  },
  get: {
    summary: "Read an appointment",
    params: idParams,
    response: { 200: appointment, ...problems(400, 404) },
  },
  cancel: {
    summary: "Cancel an appointment",
    params: idParams,
    response: { 204: { type: "null", description: "Cancelled" }, ...problems(400, 404, 409) },
  },
  schedule: {
    summary: "Workshop occupancy for one day (no customer data)",
    querystring: {
      type: "object",
      additionalProperties: false,
      required: ["dealershipId", "date"],
      properties: { dealershipId: uuid, date: { type: "string", format: "date" } },
    },
    response: {
      200: {
        type: "object",
        required: ["timezone", "opensAt", "closesAt", "bays", "technicians", "appointments"],
        properties: {
          timezone: { type: "string" },
          opensAt: { type: "string" },
          closesAt: { type: "string" },
          bays: { type: "array", items: named },
          technicians: { type: "array", items: named },
          appointments: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "bayId", "technicianId", "serviceName", "startTime", "endTime"],
              properties: {
                id: uuid, bayId: uuid, technicianId: uuid, serviceName: { type: "string" },
                startTime: instant, endTime: instant,
              },
            },
          },
        },
      },
      ...problems(400, 404),
    },
  },
  availability: {
    summary: "Bookable start times on a date (advisory: booking re-checks)",
    querystring: {
      type: "object",
      additionalProperties: false,
      required: ["dealershipId", "serviceTypeId", "date"],
      properties: {
        dealershipId: uuid,
        serviceTypeId: uuid,
        date: { type: "string", format: "date", description: "Local date at the dealership" },
        vehicleId: { ...uuid, description: "Adds vehicleBusy to each slot" },
      },
    },
    response: {
      200: {
        type: "object",
        required: ["slots"],
        properties: {
          slots: {
            type: "array",
            items: {
              type: "object",
              required: ["startTime", "endTime"],
              properties: { startTime: instant, endTime: instant, vehicleBusy: { type: "boolean" } },
            },
          },
        },
      },
      ...problems(400, 404),
    },
  },
} as const;
