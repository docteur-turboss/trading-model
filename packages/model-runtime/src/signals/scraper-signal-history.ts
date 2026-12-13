import {
	Asset,
	AssetSignalsResponse,
	type Signal,
} from "@trading-model/contracts/wire/signals";
import { ServiceId, URLString } from "@trading-model/primitives/primitives";
import { HostPort } from "@trading-model/primitives/service-identity";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import { HttpClient } from "@trading-model/runtime-http/http-client";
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

	constructor(
		tls: TlsPaths,
		private readonly _find: (name: ServiceInstanceName) => Promise<HostPort>
	) {
		this._http = HttpClient.createWithTls(tls);
	}

	async assets(): Promise<Asset[]> {
		const target = await this._find(
			ServiceInstanceName.FinancialScraperService
		);
		const answer = await this._http.get(
			URLString.of(`https://${HostPort.toAddress(target)}/v2/signals/assets`),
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
		const target = await this._find(
			ServiceInstanceName.FinancialScraperService
		);
		const base = `https://${HostPort.toAddress(target)}/v2/signals/assets/${assetId}`;
		const end = to + 1; // the route's `to` is exclusive
		const seen = new Set<string>();
		const signals: Signal[] = [];
		let cursor = from;
		while (cursor < end) {
			const query = `from=${new Date(cursor).toISOString()}&to=${new Date(end).toISOString()}`;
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
			// shortcut: a page of one instant only moves past it, so signals of that
			// instant beyond the page cap are lost; upgrade with a cursor on the route.
			cursor = Date.parse(last.observedAt) + (added === 0 ? 1 : 0);
		}
		return signals;
	}
}
