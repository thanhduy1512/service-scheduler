import { randomUUID } from "node:crypto";
import swagger from "@fastify/swagger";
import Fastify, { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type pg from "pg";
import { DomainError } from "../domain/errors.js";
import { instrumentHttp } from "../observability/http.js";
import { createMetrics } from "../observability/metrics.js";
import { Repository } from "../repository.js";
import { AvailabilityService } from "../services/availability.js";
import { BookingService, type BookingRequest } from "../services/booking.js";
import { PROBLEM_TYPE, STATUS_BY_CODE } from "./problem.js";
import { schemas } from "./schemas.js";
import { registerUi } from "./ui.js";

export interface AppOptions {
  pool: pg.Pool;
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
}

const SAFE_REQUEST_ID = /^[\w-]{1,100}$/;

export async function buildApp({ pool, now, logger = false }: AppOptions) {
  const app = Fastify({
    logger,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    },
    logController: new LogController({ requestIdLogLabel: "requestId" }),
    // Reject unknown or wrongly typed input instead of silently fixing it.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });

  const meters = createMetrics();
  instrumentHttp(app, meters);

  const repo = new Repository(pool);
  const booking = new BookingService(repo, {
    now,
    onConflict: (code) => {
      meters.bookingConflicts.add(1, { code });
      app.log.warn({ code }, "booking conflict, retrying");
    },
  });
  const availability = new AvailabilityService(repo, now);

  await app.register(swagger, {
    openapi: { openapi: "3.1.0", info: { title: "Unified Service Scheduler", version: "0.1.0" } },
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  function sendProblem(
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    code: string,
    detail: string,
    extra: Record<string, unknown> = {},
  ) {
    return reply
      .code(status)
      .type(PROBLEM_TYPE)
      .send({ type: "about:blank", title: code, status, detail, code, requestId: request.id, ...extra });
  }

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof DomainError) {
      const status = STATUS_BY_CODE[error.code];
      request.log.info({ outcome: error.code }, "request refused");
      if (status === 503) reply.header("retry-after", "1");
      return sendProblem(request, reply, status, error.code, error.message, error.details);
    }
    // Fastify's own client errors: schema validation, bad JSON, wrong content type, body too large.
    if (error.statusCode && error.statusCode < 500) {
      return sendProblem(request, reply, error.statusCode, "INVALID_REQUEST", error.message);
    }
    request.log.error({ err: error }, "unhandled error");
    return sendProblem(request, reply, 500, "INTERNAL_ERROR", "Something went wrong");
  });

  app.setNotFoundHandler((request, reply) => sendProblem(request, reply, 404, "NOT_FOUND", "No such route"));

  app.post<{ Body: BookingRequest; Headers: { "idempotency-key"?: string } }>(
    "/appointments",
    { schema: schemas.book },
    async (request, reply) => {
      let result;
      try {
        result = await booking.book(request.body, request.headers["idempotency-key"] ?? null);
      } catch (error) {
        const outcome = error instanceof DomainError ? error.code.toLowerCase() : "error";
        meters.bookingAttempts.add(1, { result: outcome });
        throw error;
      }
      const { appointment, replayed } = result;
      meters.bookingAttempts.add(1, { result: replayed ? "replayed" : "confirmed" });
      request.log.info(
        { appointmentId: appointment.id, dealershipId: appointment.dealershipId,
          serviceTypeId: appointment.serviceTypeId, outcome: replayed ? "replayed" : "confirmed" },
        "appointment booked",
      );
      if (!replayed) reply.header("location", `/appointments/${appointment.id}`);
      return reply.code(replayed ? 200 : 201).send(appointment);
    },
  );

  app.get<{ Params: { id: string } }>("/appointments/:id", { schema: schemas.get }, async (request) =>
    booking.get(request.params.id),
  );

  app.delete<{ Params: { id: string } }>("/appointments/:id", { schema: schemas.cancel }, async (request, reply) => {
    await booking.cancel(request.params.id);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { dealershipId: string; serviceTypeId: string; date: string; vehicleId?: string } }>(
    "/availability",
    { schema: schemas.availability },
    async (request) => {
      const started = performance.now();
      const slots = await availability.openSlots(request.query);
      meters.availabilityDuration.record((performance.now() - started) / 1000);
      return { slots: slots.map((s) => ({ startTime: s.start, endTime: s.end, vehicleBusy: s.vehicleBusy })) };
    },
  );

  app.get<{ Querystring: { dealershipId: string; date: string } }>(
    "/schedule",
    { schema: schemas.schedule },
    async (request) => availability.schedule(request.query),
  );

  app.get("/health", { schema: { summary: "Liveness" } }, async () => ({ status: "ok" }));

  app.get("/ready", { schema: { summary: "Readiness: database reachable" } }, async (request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready" };
    } catch (error) {
      request.log.error({ err: error }, "database unreachable");
      return sendProblem(request, reply, 503, "NOT_READY", "Database unreachable");
    }
  });

  registerUi(app);

  return app;
}
