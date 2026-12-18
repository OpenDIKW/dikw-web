import { createRequire } from "node:module";
import { trace } from "@opentelemetry/api";
import { getNumberFromEnv } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { DikwSpanProcessor } from "./dikwSpanProcessor.js";
import { exportEnabled } from "./instrumentation.js";
import { SpanStore } from "./spanStore.js";
import { buildDikwResource } from "./telemetryResource.js";

// The agent and web handlers must share the same process-global provider and store.
let sharedStore: SpanStore | null = null;

export function initAgentTelemetry(appId = "dikw-web"): SpanStore {
  // ADK captures full LLM request/response + tool I/O into span attributes by
  // default (ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS defaults to "true"). The
  // #trace page only needs span structure/timing/tokens, and the curated
  // tool_event stream already carries tool I/O — so opt out of content capture
  // to avoid exposing conversation history / system prompt / raw tool results
  // through GET /agent/sessions/{id}/traces. (DikwSpanProcessor also denylists
  // those attributes as defense in depth.)
  process.env.ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS = "false";
  if (sharedStore) {
    return sharedStore;
  }
  const store = new SpanStore();
  const spanProcessors: SpanProcessor[] = [new DikwSpanProcessor(store)];
  if (exportEnabled("TRACES")) {
    // SDK 3 processors no longer read the batching environment variables themselves.
    spanProcessors.push(
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter(),
        maxQueueSize: getNumberFromEnv("OTEL_BSP_MAX_QUEUE_SIZE"),
        maxExportBatchSize: getNumberFromEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE"),
        scheduledDelayMillis: getNumberFromEnv("OTEL_BSP_SCHEDULE_DELAY"),
        exportTimeoutMillis: getNumberFromEnv("OTEL_BSP_EXPORT_TIMEOUT"),
      }),
    );
  }

  // ADK 2.x caches a tracer from its own API 1.9 at import time. Capture that
  // proxy before API 1.10 registers the global provider, then connect the
  // already-created tracer to the same provider as new tracers.
  const adkRequire = createRequire(import.meta.resolve("@google/adk"));
  const adkApi: typeof import("@opentelemetry/api") = adkRequire("@opentelemetry/api");
  const adkProvider = adkApi.trace.getTracerProvider();

  // Explicit empty lists prevent NodeSDK's default localhost OTLP exports.
  new NodeSDK({
    resource: buildDikwResource(appId),
    autoDetectResources: false,
    spanProcessors,
    metricReaders: exportEnabled("METRICS")
      ? [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })]
      : [],
    logRecordProcessors: exportEnabled("LOGS")
      ? [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })]
      : [],
  }).start();
  const provider = trace.getTracerProvider();
  if (adkProvider !== provider && adkProvider instanceof adkApi.ProxyTracerProvider) {
    adkProvider.setDelegate(provider);
  }
  sharedStore = store;
  return store;
}
