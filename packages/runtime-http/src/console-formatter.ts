import { trace } from "@opentelemetry/api";
import { isObject } from "@trading-model/contracts/wire/primitives";
import type { JsonObject } from "@trading-model/primitives/primitives";
import { getCorrelationId } from "./correlation-id";
import { safeStringify } from "./sensitive-data-sanitizer";

export interface FormatLogEntryParams {
	label: string;
	timestamp: number;
	message: string;
	context?: JsonObject;
}

function defined(fields: JsonObject): JsonObject {
	return Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined)
	) as JsonObject;
}

function ambientFields(): JsonObject {
	const span = trace.getActiveSpan()?.spanContext();
	const valid = span && trace.isSpanContextValid(span) ? span : undefined;
	// `|| undefined`: an empty value is unknown too.
	return defined({
		service: process.env.SERVICE_NAME || undefined,
		instance: process.env.INSTANCE_ID || undefined,
		correlationId: getCorrelationId() || undefined,
		trace_id: valid?.traceId,
		span_id: valid?.spanId,
	});
}

/**
 * Formats a log entry as a single-line JSON object (promtail `json` stage).
 * A `context` field wins over an ambient one of the same name, except
 * `service` / `instance`, which always identify the emitting process (use e.g.
 * `targetService` for another one). Sensitive keys are redacted.
 */
export function formatLogEntry(params: FormatLogEntryParams): string {
	const ambient = ambientFields();
	const given = defined(params.context ?? {});
	const { context: nested, ...top } = given;
	const context = isObject(nested)
		? { ...defined(nested as JsonObject), ...top }
		: given;
	const record: JsonObject = {
		ts: new Date(params.timestamp).toISOString(),
		level: params.label,
		msg: params.message,
		...ambient,
		...context,
		service: ambient.service ?? context.service,
		instance: ambient.instance ?? context.instance,
	};
	return safeStringify(record);
}
