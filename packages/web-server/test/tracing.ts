import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { TracerProvider, type TracerProviderOptions } from "@opentelemetry/sdk-trace";

// Match NodeSDK's context and propagation defaults while keeping the test exporter in memory.
export function registerTestTracer(options?: TracerProviderOptions): TracerProvider {
  const provider = new TracerProvider(options);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );
  trace.setGlobalTracerProvider(provider);
  return provider;
}
