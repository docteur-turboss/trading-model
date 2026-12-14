import {
	Cash,
	DecimalPrecision,
	type Price,
	Volume,
} from "@trading-model/primitives/primitives";
import { resolveWalletConfig, type WalletConfigParams } from "./wallet-config";

/**
 * Wallet over several assets sharing one cash balance (ADR-0076 step 4), with
 * the costs, rounding and per-asset exposure cap of ADR-0066; the single-asset
 * wallet is this one with one asset.
 * `initialPrice` of the params only seeds every asset; use `setPrice`.
 */
export class MultiAssetWallet {
	private readonly _config: Required<WalletConfigParams>;
	private readonly _positions = new Map<string, number>();
	private readonly _prices = new Map<string, number>();
	private _cash = 0;
	private _feesPaid = 0;
	private _executionCostPaid = 0;

	constructor(
		params: WalletConfigParams,
		readonly assets: readonly string[]
	) {
		if (assets.length === 0 || new Set(assets).size !== assets.length) {
			throw new Error("assets must be a non-empty list without duplicates");
		}
		this._config = resolveWalletConfig(params);
		this.reset();
	}

	get cash(): Cash {
		return this._cash as Cash; // negative when borrowing
	}
	/** Fees and execution cost paid since the last reset, in quote currency. */
	get costsPaid(): { feesPaid: number; executionCostPaid: number } {
		return {
			feesPaid: this._feesPaid,
			executionCostPaid: this._executionCostPaid,
		};
	}
	/** Held quantity; negative only under `maxHedgeFraction` (a short). */
	position(asset: string): Volume {
		return this._positions.get(this._known(asset)) as Volume;
	}
	price(asset: string): Price {
		return this._prices.get(this._known(asset)) as Price;
	}
	/** Cash plus every position at its marked price. */
	valuation(): Cash {
		let total = this._cash;
		for (const [asset, position] of this._positions) {
			total += position * (this._prices.get(asset) as number);
		}
		return this._round(total) as Cash;
	}

	setPrice(asset: string, price: Price): void {
		if (!Number.isFinite(price) || price <= 0) {
			throw new Error(`setPrice received invalid value: ${price}`);
		}
		this._prices.set(this._known(asset), price);
	}

	/** Buys `amount` of `asset` at `fillPrice` (default: marked price), costs included. */
	buy(asset: string, amount: Volume, fillPrice?: Price): boolean {
		const held = this.position(asset);
		if (!Number.isFinite(amount) || amount <= 0) {
			return false;
		}
		const price = this._fill(asset, fillPrice);
		// Reduce a buy to what the exposure cap allows at the fill price; refuse when nothing is left.
		const { maxExposureFraction, maxLeverage, initialCash } = this._config;
		const maxPosition =
			(maxExposureFraction * maxLeverage * initialCash) / price;
		const bought = this._round(Math.min(amount, maxPosition - held));
		if (bought <= 0) {
			return false;
		}
		const cost = this._costs(bought, price, 1);
		const credit = (maxLeverage - 1) * Math.max(0, this.valuation());
		// Covering a short only lowers the risk: never refused for lack of cash.
		if (held + bought > 0 && cost.total > this._cash + credit) {
			return false;
		}
		this._cash = this._round(this._cash - cost.total);
		this._positions.set(asset, this._round(held + bought));
		this._addCosts(cost);
		return true;
	}

	/** Sells `amount` of `asset` at `fillPrice` (default: marked price), costs included. */
	sell(asset: string, amount: Volume, fillPrice?: Price): boolean {
		const held = this.position(asset);
		if (!Number.isFinite(amount) || amount <= 0) {
			return false;
		}
		const price = this._fill(asset, fillPrice);
		const { maxHedgeFraction, initialCash } = this._config;
		const room = held + (maxHedgeFraction * initialCash) / price;
		// Spot refuses an oversell; a short is reduced to what its cap allows.
		if (maxHedgeFraction > 0) {
			amount = Volume.of(Math.max(0, this._round(Math.min(amount, room))));
		}
		if (amount <= 0 || amount > room) {
			return false;
		}
		const cost = this._costs(amount, price, -1);
		this._cash = this._round(this._cash + cost.total);
		this._positions.set(asset, this._round(held - amount));
		this._addCosts(cost);
		return true;
	}

	/** Charges `rate` on the borrowed cash and on the value of the short positions. */
	finance(rate: number): void {
		let borrowed = Math.max(0, -this._cash);
		for (const [asset, position] of this._positions) {
			borrowed += Math.max(0, -position) * this.price(asset);
		}
		this._cash = this._round(this._cash - borrowed * rate);
	}

	/**
	 * Margin call: once the equity is under half the margin of the gross exposure
	 * (`gross / maxLeverage`), every position is closed at its marked price.
	 */
	marginCall(): boolean {
		let gross = 0;
		for (const [asset, position] of this._positions) {
			gross += Math.abs(position) * this.price(asset);
		}
		if (this.valuation() >= gross / this._config.maxLeverage / 2) {
			return false;
		}
		for (const [asset, position] of this._positions) {
			const side = position > 0 ? -1 : 1;
			const cost = this._costs(Math.abs(position), this.price(asset), side);
			this._cash = this._round(this._cash - side * cost.total);
			this._positions.set(asset, 0);
			this._addCosts(cost);
		}
		return true;
	}

	reset(): void {
		this._cash = this._config.initialCash;
		this._feesPaid = 0;
		this._executionCostPaid = 0;
		for (const asset of this.assets) {
			this._positions.set(asset, 0);
			this._prices.set(asset, this._config.initialPrice);
		}
	}

	/** `side` 1 = buy (pays above the price), -1 = sell (receives below it). */
	private _costs(amount: number, price: number, side: 1 | -1) {
		const { feeRate, executionCostRate } = this._config;
		const base = this._round(amount * price * (1 + side * executionCostRate));
		const fee = this._round(base * feeRate);
		return {
			total: this._round(base + side * fee),
			fee,
			executionCost: this._round(Math.abs(base - amount * price)),
		};
	}
	private _round(value: number): number {
		return DecimalPrecision.round(value, this._config.decimals);
	}
	private _known(asset: string): string {
		if (!this._positions.has(asset)) {
			throw new Error(`unknown asset: ${asset}`);
		}
		return asset;
	}
	private _fill(asset: string, fillPrice?: Price): number {
		const price = fillPrice ?? this.price(asset);
		if (!Number.isFinite(price) || price <= 0) {
			throw new Error(`fill price received invalid value: ${price}`);
		}
		return price;
	}
	private _addCosts(cost: { fee: number; executionCost: number }): void {
		this._feesPaid = this._round(this._feesPaid + cost.fee);
		this._executionCostPaid = this._round(
			this._executionCostPaid + cost.executionCost
		);
	}
}

export interface WalletAPI {
	buy: (amount: Volume, fillPrice?: Price) => boolean;
	sell: (amount: Volume, fillPrice?: Price) => boolean;
	setPrice: (newPrice: Price) => void;
	getPosition: () => Volume;
	getCash: () => Cash;
	getValuation: () => Cash;
	getPrice: () => Price;
	getPnL: () => Cash;
	getCostsPaid: () => { feesPaid: number; executionCostPaid: number };
	reset: () => void;
}

const ASSET = "asset";

export const createWallet = (params: WalletConfigParams): WalletAPI => {
	const { initialCash, decimals } = resolveWalletConfig(params);
	const wallet = new MultiAssetWallet(params, [ASSET]);
	return {
		buy: (amount, fillPrice) => wallet.buy(ASSET, amount, fillPrice),
		sell: (amount, fillPrice) => wallet.sell(ASSET, amount, fillPrice),
		setPrice: (newPrice) => wallet.setPrice(ASSET, newPrice),
		getPosition: () => wallet.position(ASSET),
		getCash: () => wallet.cash,
		getValuation: () => wallet.valuation(),
		getPrice: () => wallet.price(ASSET),
		getPnL: () =>
			Cash.round(Cash.sub(wallet.valuation(), initialCash), decimals),
		getCostsPaid: () => wallet.costsPaid,
		reset: () => wallet.reset(),
	};
};

/**
 * Reference strategy of ADR-0097: equal-weight buy and hold. At the first bar
 * each asset is bought for an equal share of the exposure cap, costs included,
 * then held; returns the valuation change per bar (0 at the first bar).
 */
export function holdReferencePnl(
	params: WalletConfigParams,
	closes: Record<string, number[]>
): number[] {
	const assets = Object.keys(closes);
	const wallet = new MultiAssetWallet(params, assets);
	const { initialCash, maxExposureFraction } = resolveWalletConfig(params);
	const budget = (initialCash * maxExposureFraction) / assets.length;
	const pnl: number[] = [];
	let previous = initialCash as number;
	for (let bar = 0; bar < closes[assets[0]].length; bar++) {
		for (const asset of assets) {
			wallet.setPrice(asset, closes[asset][bar] as Price);
			if (bar === 0) {
				// Leaves room for the costs, so the cash covers the buy.
				wallet.buy(asset, Volume.of(budget / closes[asset][0] / 1.01));
			}
		}
		const value = wallet.valuation() as number;
		pnl.push(value - previous);
		previous = value;
	}
	return pnl;
}
