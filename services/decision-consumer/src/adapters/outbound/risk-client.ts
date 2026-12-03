import { Intent } from "@trading-model/contracts/order-intent";
import {
	DurationMs,
	ServiceId,
	URLString,
} from "@trading-model/primitives/primitives";
import { HostPort } from "@trading-model/primitives/service-identity";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import { HttpClient } from "@trading-model/runtime-http/http-client";
import { z } from "zod";

const Result = z.object({
	status: z.string(),
	clientOrderId: z.string(),
	reason: z.string().optional(),
	original: z
		.object({ status: z.string(), reason: z.string().optional() })
		.optional(),
});
const Position = z.object({ quantity: z.number().min(0) });
export type IntentResult = z.infer<typeof Result>;

/** Sends intents to risk-execution with the SVID of the service; it holds no other power over it. */
export class RiskClient {
	private readonly _http: HttpClient;

	constructor(
		tls: TlsPaths,
		private readonly _find: (name: ServiceInstanceName) => Promise<HostPort>
	) {
		this._http = HttpClient.createWithTls(tls);
	}

	/** Real paper position of `symbol` (0 when flat); a transport error or a 4xx throws. */
	async position(symbol: string, signal?: AbortSignal): Promise<number> {
		const target = await this._find(ServiceInstanceName.RiskExecutionService);
		const result = await this._http.get(
			URLString.of(
				`https://${HostPort.toAddress(target)}/positions/${encodeURIComponent(symbol)}`
			),
			{ serviceName: ServiceId.of("risk-execution"), signal },
			Position
		);
		if (!result) {
			throw new Error(`Empty answer to position ${symbol}`);
		}
		return result.quantity;
	}

	/** A rejection is a result (`status: "rejected"`); a transport error or a 4xx throws. */
	async send(intent: Intent, signal?: AbortSignal): Promise<IntentResult> {
		const target = await this._find(ServiceInstanceName.RiskExecutionService);
		const result = await this._http.post(
			URLString.of(`https://${HostPort.toAddress(target)}/intents`),
			Intent.parse(intent),
			{
				serviceName: ServiceId.of("risk-execution"),
				signal,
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
