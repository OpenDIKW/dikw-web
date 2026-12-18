// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { NodeSDK, start } = vi.hoisted(() => {
  const start = vi.fn();
  return {
    start,
    NodeSDK: vi.fn(function (_config: import("@opentelemetry/sdk-node").NodeSDKConfiguration) {
      return { start };
    }),
  };
});
vi.mock("@opentelemetry/sdk-node", () => ({ NodeSDK }));

const ORIGINAL_SERVICE_NAME = process.env.OTEL_SERVICE_NAME;

beforeEach(() => {
  // telemetry.ts guards registration with a module-level flag; reset the module
  // graph so each test exercises a fresh init.
  vi.resetModules();
  vi.clearAllMocks();
  for (const signal of ["", "TRACES_", "METRICS_", "LOGS_"]) {
    vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}ENDPOINT`, undefined);
  }
  delete process.env.OTEL_SERVICE_NAME;
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (ORIGINAL_SERVICE_NAME === undefined) {
    delete process.env.OTEL_SERVICE_NAME;
  } else {
    process.env.OTEL_SERVICE_NAME = ORIGINAL_SERVICE_NAME;
  }
});

describe("buildDikwResource", () => {
  it("identifies the service as dikw-web with a version and a per-process instance id", async () => {
    const { buildDikwResource } = await import("./telemetryResource.js");
    const attrs = buildDikwResource().attributes;
    expect(attrs["service.name"]).toBe("dikw-web");
    expect(attrs["service.version"]).toEqual(expect.any(String));
    expect(String(attrs["service.version"]).length).toBeGreaterThan(0);
    expect(attrs["service.instance.id"]).toEqual(expect.any(String));
    expect(String(attrs["service.instance.id"]).length).toBeGreaterThan(0);
  });

  it("honors the standard OTEL_SERVICE_NAME override", async () => {
    process.env.OTEL_SERVICE_NAME = "dikw-web-staging";
    const { buildDikwResource } = await import("./telemetryResource.js");
    expect(buildDikwResource().attributes["service.name"]).toBe("dikw-web-staging");
  });

  it("falls back to dikw-web when OTEL_SERVICE_NAME is blank", async () => {
    process.env.OTEL_SERVICE_NAME = "   ";
    const { buildDikwResource } = await import("./telemetryResource.js");
    expect(buildDikwResource().attributes["service.name"]).toBe("dikw-web");
  });

  it("keeps service.instance.id stable across calls within a process", async () => {
    // service.instance.id identifies one running process — repeated builds (later
    // phases reuse the resource for metrics/logs) must report the SAME id, not a
    // fresh one per call, or signals from one sidecar split across instances.
    const { buildDikwResource } = await import("./telemetryResource.js");
    const a = buildDikwResource().attributes["service.instance.id"];
    const b = buildDikwResource().attributes["service.instance.id"];
    expect(a).toBe(b);
  });
});

describe("initAgentTelemetry", () => {
  it("registers the DikwSpanProcessor with the dikw-web resource and returns a SpanStore", async () => {
    const { initAgentTelemetry } = await import("./telemetry.js");
    const { SpanStore } = await import("./spanStore.js");
    const { DikwSpanProcessor } = await import("./dikwSpanProcessor.js");

    const store = initAgentTelemetry();
    expect(store).toBeInstanceOf(SpanStore);

    expect(NodeSDK).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    const { spanProcessors, resource, metricReaders, logRecordProcessors, autoDetectResources } =
      NodeSDK.mock.calls[0][0];
    expect(autoDetectResources).toBe(false);
    expect(metricReaders).toEqual([]);
    expect(logRecordProcessors).toEqual([]);
    expect(spanProcessors).toHaveLength(1);
    expect(spanProcessors?.[0]).toBeInstanceOf(DikwSpanProcessor);
    expect(resource.attributes["service.name"]).toBe("dikw-web");
  });

  it("keeps all exporters off for blank endpoints", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "  ");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "  ");
    const { initAgentTelemetry } = await import("./telemetry.js");
    initAgentTelemetry();
    const [config] = NodeSDK.mock.calls[0];
    expect(config.spanProcessors).toHaveLength(1);
    expect(config.metricReaders).toEqual([]);
    expect(config.logRecordProcessors).toEqual([]);
  });

  it.each([
    ["OTEL_EXPORTER_OTLP_ENDPOINT", 2, 1, 1],
    ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", 2, 0, 0],
    ["OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", 1, 1, 0],
    ["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", 1, 0, 1],
  ] as const)("enables only the signals configured by %s", async (key, spans, metrics, logs) => {
    vi.stubEnv(key, "http://localhost:4318");
    const { initAgentTelemetry } = await import("./telemetry.js");
    initAgentTelemetry();
    const [config] = NodeSDK.mock.calls[0];
    expect(config.spanProcessors).toHaveLength(spans);
    expect(config.metricReaders).toHaveLength(metrics);
    expect(config.logRecordProcessors).toHaveLength(logs);
  });

  it("is idempotent: registers once and returns the same shared store", async () => {
    const { initAgentTelemetry } = await import("./telemetry.js");

    const first = initAgentTelemetry();
    const second = initAgentTelemetry();
    const third = initAgentTelemetry();

    expect(NodeSDK).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    // Same instance every time — agent + web entry points share one store.
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it("keeps message content out of spans (privacy default)", async () => {
    const { initAgentTelemetry } = await import("./telemetry.js");

    initAgentTelemetry();

    expect(process.env.ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS).toBe("false");
  });
});
