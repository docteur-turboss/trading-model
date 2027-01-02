import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { isObject } from "@trading-model/contracts/wire/primitives";
import type { Asset } from "@trading-model/contracts/wire/signals";
import type { SectorPort, SectorView, StatePort } from "../../domain/ports";

/** The last successful registry read, as saved in `RISK_STATE_DIR`. */
export type SectorCopy = Pick<SectorView, "at" | "sectors">;

/**
 * The only builder of the symbol -> sector table: the scraper registry (`GET /v2/signals/assets`, ADR-0076), asset alias `binance`.
 * Each successful read replaces the copy in `store`; until the first one, and while the scraper is unreachable, the last copy is served (also after a restart).
 * Display only (ADR-0064): no order path reads it, and a failure is logged, never thrown.
 */
export class ScraperSectors implements SectorPort {
	private _view: SectorView = { status: "unknown", at: null, sectors: {} };

	constructor(
		private readonly _assets: () => Promise<Asset[]>,
		private readonly _store: StatePort<SectorCopy>,
		private readonly _now: () => number = Date.now
	) {}

	async refresh(): Promise<void> {
		if (this._view.at === null) {
			const copy = await this._loadCopy();
			if (copy) {
				this._view = { ...copy, status: "copy" };
			}
		}
		let assets: Asset[];
		try {
			assets = await this._assets();
		} catch (error) {
			if (this._view.at !== null) {
				this._view = { ...this._view, status: "copy" };
			}
			getLogger().warn("sector registry unreachable", {
				error: normalizeError(error),
				copyAt: this._view.at,
			});
			return;
		}
		const sectors = Object.fromEntries(
			assets.flatMap((asset) =>
				asset.aliases?.binance ? [[asset.aliases.binance, asset.sector]] : []
			)
		);
		this._view = { status: "fresh", at: this._now(), sectors };
		try {
			await this._store.save({ at: this._view.at, sectors });
		} catch (error) {
			getLogger().warn("sector copy not saved", {
				error: normalizeError(error),
			});
		}
	}

	current(): SectorView {
		return this._view;
	}

	private async _loadCopy(): Promise<SectorCopy | null> {
		try {
			const copy = await this._store.load();
			if (copy && !(Number.isFinite(copy.at) && isObject(copy.sectors))) {
				throw new Error("sector copy has no `at` or `sectors`");
			}
			return copy;
		} catch (error) {
			getLogger().warn("sector copy unreadable", {
				error: normalizeError(error),
			});
			return null;
		}
	}
}
