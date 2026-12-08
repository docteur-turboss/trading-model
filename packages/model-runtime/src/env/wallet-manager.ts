import {
	Cash,
	type Price,
	type Volume,
} from "@trading-model/primitives/primitives";
import { MultiAssetWallet } from "./multi-asset-wallet";
import { resolveWalletConfig, type WalletConfigParams } from "./wallet-config";

export type { WalletConfigParams as WalletConfig };

export interface WalletAPI {
	/** Buys at `fillPrice`, the marked price when omitted. */
	buy: (amount: Volume, fillPrice?: Price) => boolean;
	/** Sells at `fillPrice`, the marked price when omitted. */
	sell: (amount: Volume, fillPrice?: Price) => boolean;
	setPrice: (newPrice: Price) => void;
	getPosition: () => Volume;
	getCash: () => Cash;
	getValuation: () => Cash;
	getPrice: () => Price;
	getPnL: () => Cash;
	/** Fees and execution cost paid since the last reset. */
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
