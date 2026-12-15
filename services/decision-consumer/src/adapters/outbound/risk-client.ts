import {
	Intent,
	POSITION_EPSILON,
} from "@trading-model/contracts/order-intent";
import { DurationMs, ServiceId } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import {
	HttpClient,
	serviceUrl,
} from "@trading-model/runtime-http/http-client";
import { z } from "zod";

const Result = z.object({
	status: z.string(),
	clientOrderId: z.string(),
	reason: z.string().optional(),
	original: z
		.object({ status: z.string(), reason: z.string().optional() })
		.optional(),
});
// Open quantities default to 0: a risk-execution of the previous release does not send them.
const Position = z.object({
	quantity: z.number().min(-POSITION_EPSILON),
	openBuy: z.number().default(0),
	openSell: z.number().default(0),
});
export type IntentResult = z.infer<typeof Result>;

/** Two attempts of 2 s plus one backoff: under 5 s, not the client default (10 s × 4) that stalls the models of a pass. */
const POSITION_TIMEOUT_MS = DurationMs.of(2_000);
const POSITION_RETRY_COUNT = 1;

/** Sends intents to risk-execution with the SVID of the service; it holds no other power over it. */
export class RiskClient {
	private readonly _http: HttpClient;

	constructor(tls: TlsPaths) {
		this._http = HttpClient.createWithTls(tls);
	}

	/** Real paper position of `symbol` (0 when flat) and its open quantities; a transport error or a 4xx throws. */
	async position(symbol: string): Promise<z.output<typeof Position>> {
		const result = await this._http.get(
			serviceUrl(
				ServiceInstanceName.RiskExecutionService,
				`/positions/${encodeURIComponent(symbol)}`
			),
			{
				serviceName: ServiceId.of("risk-execution"),
				timeoutMs: POSITION_TIMEOUT_MS,
				retryCount: POSITION_RETRY_COUNT,
			},
			Position
		);
		if (!result) {
			throw new Error(`Empty answer to position ${symbol}`);
		}
		return { ...result, quantity: Math.max(0, result.quantity) };
	}

	/** A rejection is a result (`status: "rejected"`); a transport error or a 4xx throws. */
	async send(intent: Intent): Promise<IntentResult> {
		const result = await this._http.post(
			serviceUrl(ServiceInstanceName.RiskExecutionService, "/intents"),
			Intent.parse(intent),
			{
				serviceName: ServiceId.of("risk-execution"),
				// A replay after a lost answer would come back as a false duplicate; the next pass retries with the same decisionId.
				retryCount: 0,
				timeoutMs: DurationMs.of(5_000),
			},
			Result
		);
		if (!result) {
			throw new Error(`Empty answer to intent ${intent.decisionId}`);
		}
		return result;
	}
}
