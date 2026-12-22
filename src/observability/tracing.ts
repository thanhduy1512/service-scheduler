import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";

export const tracer = trace.getTracer("service-scheduler");

/** Runs `work` in a child span. A no-op without a registered SDK. */
export function traced<T>(name: string, work: () => Promise<T>, attributes: Attributes = {}): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await work();
    } catch (error) {
      // Only the type and code: database error messages can quote row values.
      const { name: type, code } = error as Error & { code?: string };
      span.setAttributes({ "error.type": code ?? type });
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
