/**
 * First import of the entry point: starts tracing before `express` and `https`
 * are loaded, so the instrumentations can patch them.
 */
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { startTelemetry } from "@trading-model/runtime-http/telemetry";

startTelemetry(ServiceInstanceName.FinancialScraperService);
