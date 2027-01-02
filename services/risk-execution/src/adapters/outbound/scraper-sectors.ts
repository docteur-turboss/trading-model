import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { Asset } from "@trading-model/contracts/wire/signals";
import type { SectorPort, SectorView, StatePort } from "../../domain/ports";

/** The last successful registry read: Binance symbol -> sector, read at `at` (epoch ms). */
export interface SectorCopy {
	at: number;
	sectors: Record<string, string>;
}

/**
 * The only builder of the symbol -> sector table: the scraper registry (`GET /v2/signals/assets`, ADR-0076), asset alias `binance`.
 * Each successful read replaces the copy in `store`; while the scraper is unreachable, even after a restart, the last copy is served.
 * Display only (ADR-0064): no order path reads it, and a failure is logged, never thrown.
 */
export class ScraperSectors implements SectorPort {
	private _copy: SectorCopy | null = null;
	private _fresh = false;

	constructor(
		private readonly _assets: () => Promise<Asset[]>,
		private readonly _store: StatePort<SectorCopy>,
		private readonly _now: () => number = Date.now
	) {}

	async refresh(): Promise<void> {
		let assets: Asset[];
		try {
			assets = await this._assets();
		} catch (error) {
			this._fresh = false;
			this._copy ??= await this._loadCopy();
			getLogger().warn("sector registry unreachable", {
				error: normalizeError(error),
				copyAt: this._copy?.at ?? null,
			});
			return;
		}
		const sectors: Record<string, string> = {};
		for (const asset of assets) {
			if (asset.aliases?.binance) {
				sectors[asset.aliases.binance] = asset.sector;
			}
		}
		this._copy = { at: this._now(), sectors };
		this._fresh = true;
		try {
			await this._store.save(this._copy);
		} catch (error) {
			getLogger().warn("sector copy not saved", {
				error: normalizeError(error),
			});
		}
	}

	current(): SectorView {
		const copy = this._copy;
		return {
			status: copy ? (this._fresh ? "fresh" : "copy") : "unknown",
			at: copy?.at ?? null,
			sectors: copy?.sectors ?? {},
		};
	}

	private async _loadCopy(): Promise<SectorCopy | null> {
		try {
			const copy = await this._store.load();
			if (
				copy &&
				!(Number.isFinite(copy.at) && copy.sectors instanceof Object)
			) {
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
