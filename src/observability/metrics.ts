import { metrics } from "@opentelemetry/api";

// The SDK's default buckets assume milliseconds. These are in seconds.
const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Created per app, after the SDK is registered. Labels are low-cardinality only. */
export function createMetrics() {
  const meter = metrics.getMeter("service-scheduler");
  const histogram = (name: string, description: string) =>
    meter.createHistogram(name, { description, unit: "s", advice: { explicitBucketBoundaries: SECONDS } });
  return {
    httpRequests: meter.createCounter("http_requests_total", { description: "Requests by route and status" }),
    httpDuration: histogram("http_request_duration_seconds", "Request latency"),
    bookingAttempts: meter.createCounter("booking_attempts_total", { description: "Booking requests by result" }),
    bookingConflicts: meter.createCounter("booking_conflicts_total", {
      description: "Inserts that lost to another writer and were retried",
    }),
    availabilityDuration: histogram("availability_query_duration_seconds", "Availability lookup latency"),
  };
}
