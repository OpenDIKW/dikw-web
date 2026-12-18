// @vitest-environment node
import { BaseAgent, InMemoryRunner } from "@google/adk";
import { context, logs, propagation, trace } from "@opentelemetry/api";
import { afterEach, expect, it, vi } from "vitest";
import { initAgentTelemetry } from "./telemetry.js";

// Run real invocation and agent spans without a model or network access.
class LocalAgent extends BaseAgent {
  protected async *runAsyncImpl() {
    yield* [];
  }
  protected async *runLiveImpl() {
    yield* [];
  }
}

afterEach(() => {
  trace.disable();
  context.disable();
  propagation.disable();
  logs.disable();
  vi.unstubAllEnvs();
});

it("keeps ADK's preloaded tracer and the sidecar on the same trace without an exporter", async () => {
  for (const signal of ["", "TRACES_", "LOGS_", "METRICS_"]) {
    vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}ENDPOINT`, undefined);
  }
  vi.stubEnv("OTEL_TRACES_SAMPLER", "always_on");
  vi.stubEnv("OTEL_SDK_DISABLED", "false");
  const store = initAgentTelemetry();
  const runner = new InMemoryRunner({
    appName: "test",
    agent: new LocalAgent({ name: "local" }),
  });
  const userId = "test";
  const { id } = await runner.sessionService.createSession({ appName: "test", userId });
  await trace.getTracer("sidecar").startActiveSpan("parent", async (parent) => {
    try {
      expect(parent.isRecording()).toBe(true);
      for await (const event of runner.runAsync({
        userId,
        sessionId: id,
        newMessage: { role: "user", parts: [{ text: "hello" }] },
      })) {
        void event;
      }
    } finally {
      parent.end();
    }
  });
  const { invocations } = store.getSessionTraces(id);
  expect(invocations).toHaveLength(1);
  expect(invocations[0].spans.map((span) => span.name)).toEqual(
    expect.arrayContaining(["parent", "invocation", "invoke_agent local"]),
  );
});
