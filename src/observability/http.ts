import { context, propagation, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { createMetrics } from "./metrics.js";
import { tracer } from "./tracing.js";

/** Probes run every few seconds and would drown the real traces. */
const UNTRACED = new Set(["/health", "/ready"]);

/** One server span and the RED metrics for every request. */
export function instrumentHttp(app: FastifyInstance, meters: ReturnType<typeof createMetrics>): void {
  const spans = new WeakMap<FastifyRequest, Span>();
  // The route template, never the raw URL: ids would explode label cardinality.
  const routeOf = (request: FastifyRequest) => request.routeOptions.url ?? "unmatched";

  app.addHook("onRequest", (request, reply, done) => {
    const route = routeOf(request);
    if (UNTRACED.has(route)) return done();

    const parent = propagation.extract(context.active(), request.headers);
    const span = tracer.startSpan(
      `${request.method} ${route}`,
      { kind: SpanKind.SERVER, attributes: { "http.request.method": request.method, "http.route": route } },
      parent,
    );
    spans.set(request, span);

    const { traceId } = span.spanContext();
    if (trace.isSpanContextValid(span.spanContext())) {
      reply.header("x-trace-id", traceId);
      request.log = reply.log = request.log.child({ traceId });
    }
    context.with(trace.setSpan(parent, span), done);
  });

  app.addHook("onResponse", async (request, reply) => {
    const labels = { method: request.method, route: routeOf(request), status: reply.statusCode };
    meters.httpRequests.add(1, labels);
    meters.httpDuration.record(reply.elapsedTime / 1000, labels);

    const span = spans.get(request);
    if (!span) return;
    span.setAttributes({ "http.response.status_code": reply.statusCode, "request.id": request.id });
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });

  app.addHook("onRequestAbort", async (request) => {
    const span = spans.get(request);
    span?.setAttribute("http.aborted", true);
    span?.end();
  });
}
