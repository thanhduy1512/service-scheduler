import { context, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider, type TracerProviderOptions } from "@opentelemetry/sdk-trace";

/** Global tracer provider, plus the context and W3C `traceparent` propagation it relies on. */
export function registerTracing(options: TracerProviderOptions): TracerProvider {
  const provider = new TracerProvider(options);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  return provider;
}

/**
 * Wires the OpenTelemetry SDK for the server process. Must run before buildApp.
 * Metrics are served for Prometheus on their own port, so they are not exposed with the API.
 * Traces are exported only when OTEL_EXPORTER_OTLP_ENDPOINT is set, but trace ids are always
 * created, so logs can be correlated either way.
 */
export function startTelemetry(env: NodeJS.ProcessEnv = process.env): () => Promise<void> {
  const resource = resourceFromAttributes({ "service.name": env.OTEL_SERVICE_NAME ?? "service-scheduler" });

  const tracerProvider = registerTracing({
    resource,
    spanProcessors: env.OTEL_EXPORTER_OTLP_ENDPOINT ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] : [],
  });

  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PrometheusExporter({
        host: env.METRICS_HOST ?? "127.0.0.1",
        port: Number(env.METRICS_PORT ?? 9464),
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  return async () => {
    await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
  };
}
