import {
	type Price,
	Probability,
	Volume,
} from "@trading-model/primitives/primitives";
import {
	bracketLevels,
	bracketQuantity,
	minStopFraction,
} from "../env/bracket";
import { createWallet, type WalletAPI } from "../env/multi-asset-wallet";
import {
	DEFAULT_MAX_EXPOSURE_FRACTION,
	type WalletConfigParams,
} from "../env/wallet-config";
import { ActionMapper, type ActionSetId } from "./action-mapper";
import { TradeAction } from "./action-types";
import { observe } from "./agent-state";
import { applyInputMask } from "./input-mask";

/** Epsilon-greedy exploration: starts at `epsilonStart`, multiplied by `epsilonDecay` per step down to `epsilonMin`. */
export interface StateManagerConfig {
	epsilonStart?: number;
	epsilonMin?: number;
	epsilonDecay?: number;
}

/** The network the agent decides with: its Q-values for an input. */
export interface PolicyNetwork {
	forward(input: Float32Array): { output: Float32Array };
}

export interface TradingAgentConfig {
	wallet: WalletConfigParams;
	/** Uniform [0, 1) source of the exploration. */
	rng?: () => number;
	tradeAmount?: Volume;
	actionSet?: ActionSetId;
	stateManagerCfg?: StateManagerConfig;
	/** Show the position to the network (default); false feeds a constant. */
	observePosition?: boolean;
	/** Input groups of the genome (ADR-0082): a false group is zeroed before the network. */
	inputMask?: readonly boolean[];
	/**
	 * Size every trade as this share of the initial cash at the current price,
	 * instead of `tradeAmount` units: a fixed unit count cannot be bought once
	 * one unit costs more than the cash (BTC). A sale never exceeds the position.
	 */
	tradeFraction?: number;
	/**
	 * Bracket exits (ADR-0096, FEATURE_BRACKET_EXITS): every buy carries a stop
	 * and a target at twice its distance, sized on risk; `onBar` closes it.
	 * `stopFraction` is the stop distance, floored at the exposure-cap minimum.
	 */
	bracketExits?: boolean;
	stopFraction?: number;
}

const VolumeDecimals = 1e8;
const floorVolume = (units: number): Volume =>
	Volume.of(Math.floor(units * VolumeDecimals) / VolumeDecimals);

interface StepResult {
	/** What the network saw: market features followed by the agent state. */
	state: Float32Array;
	action: TradeAction;
	/** Output unit the policy acted on (exploration included). */
	actionIndex: number;
	/**
	 * Reward of the decision taken at the previous step, realised now: the PnL
	 * change from just before its trade (its cost) to this step's price (the
	 * move on the position it left). 0 at the first step of an episode.
	 */
	reward: number;
}

/** Decides and trades on a wallet with a given network (ADR-0066); training stays in trader-trainer. */
export class TradingAgent {
	private readonly _observePosition: boolean;
	private readonly _inputMask: readonly boolean[] | undefined;
	private readonly _exposureCash: number;
	private readonly _tradeCash: number | undefined;
	private readonly _bracket:
		| { capital: number; stopFraction: number }
		| undefined;
	/** Levels of the open position, set by the last buy. */
	private _levels: { stop: number; target: number } | undefined;
	/** PnL just before the previous decision's trade; null before the first. */
	private _pnlBeforeLastTrade: number | null = null;
	private readonly _actionMapper: ActionMapper;
	private readonly _epsilonCfg: StateManagerConfig;
	private _epsilon: number;
	public readonly wallet: WalletAPI;

	constructor(
		cfg: TradingAgentConfig,
		private readonly _network: PolicyNetwork
	) {
		this._observePosition = cfg.observePosition ?? true;
		this._inputMask = cfg.inputMask;
		this._tradeCash =
			cfg.tradeFraction === undefined
				? undefined
				: Number(cfg.wallet.initialCash) * cfg.tradeFraction;
		this._exposureCash =
			Number(cfg.wallet.initialCash) *
			(cfg.wallet.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION);
		this.wallet = createWallet(cfg.wallet);
		if (cfg.bracketExits) {
			const exposure =
				cfg.wallet.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION;
			this._bracket = {
				capital: Number(cfg.wallet.initialCash),
				stopFraction: Math.max(
					cfg.stopFraction ?? 0,
					minStopFraction(exposure)
				),
			};
		}
		this._epsilonCfg = cfg.stateManagerCfg ?? {};
		this._epsilon = Probability.of(this._epsilonCfg.epsilonStart ?? 1);
		this._actionMapper = new ActionMapper(cfg);
	}

	/**
	 * Marks the wallet to `price`, settles the previous decision's reward,
	 * then decides and trades at `fillPrice` (the next bar's open, ADR-0066;
	 * the marked price when omitted). The trade is sized on the marked price,
	 * the only one known at decision time. A decision's reward is only known
	 * one step later: the price move it is exposed to comes with the next price.
	 */
	public step(
		input: Float32Array,
		price?: Price,
		fillPrice?: Price,
		barsSince?: number
	): StepResult {
		if (price !== undefined) {
			this.wallet.setPrice(price);
		}
		const markedPnl = Number(this.wallet.getPnL());
		const reward =
			this._pnlBeforeLastTrade === null
				? 0
				: markedPnl - this._pnlBeforeLastTrade;

		const state = this._observe(input, barsSince);
		const { output } = this._network.forward(state);
		const { action, amount, share, outputIndex } = this._actionMapper.map(
			output,
			this._epsilon
		);
		const size = this._tradeSize(action, amount, share);
		const bought = action === TradeAction.Buy && this._buy(size, fillPrice);
		const executed =
			bought ||
			(action === TradeAction.Sell && this.wallet.sell(size, fillPrice));
		this._pnlBeforeLastTrade = markedPnl;
		this._epsilon = Math.max(
			this._epsilonCfg.epsilonMin ?? 0.01,
			this._epsilon * (this._epsilonCfg.epsilonDecay ?? 0.995)
		);

		return {
			state,
			action: executed ? action : TradeAction.None,
			actionIndex: outputIndex,
			reward,
		};
	}

	private _buy(size: Volume, fillPrice?: Price): boolean {
		const bracket = this._bracket;
		if (!bracket) {
			return this.wallet.buy(size, fillPrice);
		}
		const entry = Number(fillPrice ?? this.wallet.getPrice());
		const { stopFraction, capital } = bracket;
		const position = Number(this.wallet.getPosition());
		const units = bracketQuantity(
			capital,
			entry,
			stopFraction,
			position * entry * stopFraction
		);
		if (!this.wallet.buy(floorVolume(units), fillPrice)) {
			return false;
		}
		this._levels = bracketLevels(entry, stopFraction);
		return true;
	}

	/**
	 * Closes the position at its stop, or at its target, when the bar reached
	 * it; both in one bar: the stop (worst case). A gap fills at the level.
	 */
	public onBar(bar: { high?: number; low?: number }): void {
		const levels = this._levels;
		const position = this.wallet.getPosition();
		if (
			!levels ||
			Number(position) <= 0 ||
			bar.high === undefined ||
			bar.low === undefined
		) {
			return;
		}
		const exit =
			bar.low <= levels.stop
				? levels.stop
				: bar.high >= levels.target
					? levels.target
					: undefined;
		if (exit !== undefined) {
			this.wallet.sell(position, exit as Price);
		}
	}

	private _tradeSize(
		action: TradeAction,
		mapped: Volume,
		share?: number
	): Volume {
		if (share !== undefined) {
			return this._partialSize(action, share);
		}
		if (this._tradeCash === undefined || action === TradeAction.Hold) {
			return mapped;
		}
		let units = this._tradeCash / Number(this.wallet.getPrice());
		if (action === TradeAction.Sell) {
			units = Math.min(units, Number(this.wallet.getPosition()));
		}
		return floorVolume(units);
	}

	private _partialSize(action: TradeAction, share: number): Volume {
		const position = Number(this.wallet.getPosition());
		const base =
			action === TradeAction.Sell
				? position
				: Math.max(
						0,
						this._exposureCash / Number(this.wallet.getPrice()) - position
					);
		return floorVolume(base * share);
	}

	/** Q-values for these market features and the agent's current holding. */
	public forwardPass(input: Float32Array): { output: Float32Array } {
		return this._network.forward(this._observe(input));
	}

	private _observe(input: Float32Array, barsSince?: number): Float32Array {
		return observe(
			applyInputMask(input, this._inputMask),
			this.wallet,
			this._observePosition,
			barsSince
		);
	}

	public get epsilon(): number {
		return this._epsilon;
	}

	public resetEpisode(): void {
		this._pnlBeforeLastTrade = null;
		this.wallet.reset();
		this._epsilon = this._epsilonCfg.epsilonStart ?? 1;
	}
}
