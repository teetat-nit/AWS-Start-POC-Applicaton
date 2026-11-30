/**
 * OpenTelemetry bootstrap. Import this BEFORE anything else in main.ts (see src/tracing.ts in each app),
 * so the auto-instrumentations can patch http, express and the AWS SDK as they load.
 *
 * In AWS each task runs an ADOT collector sidecar on localhost:4318 (OTLP/HTTP):
 *   traces  -> AWS X-Ray        (service map, latency, errors)
 *   metrics -> CloudWatch (EMF) (request rate/latency + business metrics)
 * Locally telemetry is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g. to a local collector or Jaeger).
 *
 * Kept separate from the package root on purpose: importing it must not load NestJS first.
 */
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { AWSXRayIdGenerator } from '@opentelemetry/id-generator-aws-xray';
import { AWSXRayPropagator } from '@opentelemetry/propagator-aws-xray';
import { awsEcsDetector } from '@opentelemetry/resource-detector-aws';
import { envDetector, processDetector, resourceFromAttributes } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import type { IncomingMessage } from 'node:http';

export interface TelemetryOptions {
  /** Default service name; OTEL_SERVICE_NAME overrides it. */
  serviceName: string;
  serviceVersion?: string;
}

let started = false;

export function startTelemetry(options: TelemetryOptions): void {
  if (started || process.env.OTEL_SDK_DISABLED === 'true' || !process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  started = true;

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? options.serviceName,
      [ATTR_SERVICE_VERSION]: options.serviceVersion ?? process.env.SERVICE_VERSION ?? 'dev',
    }),
    // OTEL_RESOURCE_ATTRIBUTES (deployment.environment, ...) + ECS task/cluster/container metadata.
    resourceDetectors: [envDetector, processDetector, awsEcsDetector],
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: 60_000 }),
    ],
    // X-Ray-compatible trace IDs, and honour the X-Amzn-Trace-Id header the ALB adds.
    idGenerator: new AWSXRayIdGenerator(),
    textMapPropagator: new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator(), new AWSXRayPropagator()],
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-http': {
          // ALB health checks every 30 s would drown out real traffic.
          ignoreIncomingRequestHook: (req: IncomingMessage) => req.url?.endsWith('/health') ?? false,
        },
      }),
    ],
  });
  sdk.start();

  const shutdown = () => {
    sdk.shutdown().catch(() => undefined);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
