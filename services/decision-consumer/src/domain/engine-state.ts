import type { AllocationDecided } from "@trading-model/contracts/decision-events";
import { type Market, Reliability } from "./reliability";

/** What `GET /engine` answers: one decision, or the reason there is none. */
export type EngineView =
	| { decided: false; reason: "no-promoted-model" | "no-decision-yet" }
	| {
			decided: true;
			model: { symbol: string; version: string };
			/** Open time of the decided bar and the time the decision was made (ms). */
			bar: number;
			decidedAt: number;
			sectors: AllocationDecided["sectors"];
			assets?: AllocationDecided["assets"];
			cash?: number;
			analysts?: AllocationDecided["analysts"];
	  };

/** Last decision of the allocator, kept whole so every field of a read comes from the same bar. */
export class EngineState {
	private readonly _reliability = new Reliability();
	private _last: { decision: AllocationDecided; decidedAt: number } | undefined;

	/** `promoted`: an allocator is promoted and allowed to decide. */
	constructor(private readonly _promoted: boolean) {}

	/** `market`: the candles of the bar, to judge the advices whose horizon is over. */
	record(decision: AllocationDecided, decidedAt: number, market: Market): void {
		this._reliability.update(decision.version, decision.analysts, market);
		this._last = { decision, decidedAt };
	}

	/**
	 * `level` `sectors`: the sector shares only; `full`: assets, cash and analysts too.
	 * `sector`: only that sector and its analysts; undefined when it is not in the decision.
	 */
	read(level: "sectors" | "full", sector?: string): EngineView | undefined {
		if (!this._last) {
			return {
				decided: false,
				reason: this._promoted ? "no-decision-yet" : "no-promoted-model",
			};
		}
		const { decision, decidedAt } = this._last;
		const { symbol, version, bar } = decision;
		const sectors = decision.sectors.filter(
			(one) => sector === undefined || one.symbol === sector
		);
		if (sectors.length === 0) {
			return undefined;
		}
		const base = { decided: true, model: { symbol, version }, bar, decidedAt };
		if (level === "sectors") {
			return { ...base, decided: true, sectors };
		}
		const analysts = decision.analysts
			.filter((one) => sector === undefined || one.sector === sector)
			.map((one) => ({ ...one, ...this._reliability.read(one.symbol) }));
		const kept = new Set(analysts.map((one) => one.symbol));
		return {
			...base,
			decided: true,
			sectors,
			analysts,
			assets: decision.assets.filter(
				(one) => sector === undefined || kept.has(one.symbol)
			),
			cash: decision.cash,
		};
	}
}
