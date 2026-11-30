// Must be the first import in main.ts: instrumentation patches modules as they are loaded.
import { startTelemetry } from '@happy-path/platform/telemetry';

startTelemetry({ serviceName: 'identity' });
