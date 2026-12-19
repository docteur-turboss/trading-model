import {
	Asset,
	AssetSignalsResponse,
	type Signal,
} from "@trading-model/contracts/wire/signals";
import { ServiceId, URLString } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import {
	HttpClient,
	serviceUrl,
} from "@trading-model/runtime-http/http-client";
import { z } from "zod";

/** Stored signals of an asset, served by the scraper (ADR-0036). */
export interface SignalHistoryPort {
	/**
	 * Every signal of `assetId` (own, sector and area) observed in
	 * `[from, to]` (epoch ms), oldest first, no duplicate: nothing observed
	 * after `to` is read (point-in-time, ADR-0030).
	 */
	loadWindow(assetId: string, from: number, to: number): Promise<Signal[]>;
	/** Assets of the registry, with their `assetType` and `sector` (ADR-0076 Q2). */
	assets(): Promise<Asset[]>;
}

/**
 * Reads signals through the scraper's route `GET /v2/signals/assets/:assetId`;
 * a window the route cuts (`truncated`) is read again from its last signal.
 */
export class ScraperSignalHistory implements SignalHistoryPort {
	private readonly _http: HttpClient;

	constructor(tls: TlsPaths) {
		this._http = HttpClient.createWithTls(tls);
	}

	async assets(): Promise<Asset[]> {
		const answer = await this._http.get(
			serviceUrl(
				ServiceInstanceName.FinancialScraperService,
				"/v2/signals/assets"
			),
			{ serviceName: ServiceId.of("financial-scraper") },
			z.object({ assets: z.array(Asset) })
		);
		if (!answer) {
			throw new Error("Empty asset registry answer");
		}
		return answer.assets;
	}

	async loadWindow(
		assetId: string,
		from: number,
		to: number
	): Promise<Signal[]> {
		const base = serviceUrl(
			ServiceInstanceName.FinancialScraperService,
			`/v2/signals/assets/${assetId}`
		);
		const end = to + 1; // the route's `to` is exclusive
		const seen = new Set<string>();
		const signals: Signal[] = [];
		let cursor = from;
		let afterId = "";
		while (cursor < end) {
			const query = `from=${new Date(cursor).toISOString()}&to=${new Date(end).toISOString()}${afterId && `&afterId=${encodeURIComponent(afterId)}`}`;
			const answer = await this._http.get(
				URLString.of(`${base}?${query}`),
				{ serviceName: ServiceId.of("financial-scraper") },
				AssetSignalsResponse
			);
			if (!answer) {
				throw new Error(`Empty signal answer for ${assetId}`);
			}
			let added = 0;
			for (const signal of answer.signals) {
				if (Date.parse(signal.observedAt) <= to && !seen.has(signal.id)) {
					seen.add(signal.id);
					signals.push(signal);
					added++;
				}
			}
			const last = answer.signals[answer.signals.length - 1];
			if (!(answer.truncated && last)) {
				break;
			}
			// A route without `afterId` (N-1) ignores it: a page of one instant then moves past it.
			cursor = Date.parse(last.observedAt) + (added === 0 ? 1 : 0);
			afterId = added === 0 ? "" : last.id;
		}
		return signals;
	}
}
