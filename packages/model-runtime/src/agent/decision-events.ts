import type { FeatureVector } from "../feature-vector";
import { FEATURE_DIM } from "../feature-vector-codec";
import { MARKET_GROUP_FIELDS, MARKET_GROUPS } from "../features/market-groups";
import { drain, SLICE_BARS, type Sliced } from "../sliced";
import { AGENT_STATE_DIM } from "./agent-state";

/** What the event detectors read of a bar. */
interface MarketStep {
	price: number;
	features: FeatureVector;
	/** Open time of the bar, in ms: anchors the `frameSkip` cadence. */
	timestamp?: number;
	/** Read by anchored detectors. */
	volume?: number;
}

/** The decision gene of a genome (ADR-0076 §5). */
export interface DecisionGenome {
	mode: "every_bar" | "on_event";
	priceMove: number;
	volumeMultiple: number;
	minGap: number;
	/** Allocator only: on a bar, only the `topK` strongest events across assets decide. */
	topK?: number;
	/** Set: detectors and `minGap` read a bounded history, whatever the series' first bar. */
	anchorBars?: number;
	/** FEATURE_EXTRA_EVENT_DETECTORS: each detector fires only if its gene is set. */
	bookImbalance?: number;
	tradeMultiple?: number;
	maFast?: number;
	maSlow?: number;
}

/** When the genome decides: every `frameSkip` bars, or on events. */
export interface HorizonGenome {
	frameSkip: number;
	decision?: DecisionGenome;
}

/** Bars the price-move detector looks back over. */
const EVENT_WINDOW = 5;

/** Network input shown for a gap this long or longer (and for the first decision). */
export const MAX_BARS_SINCE_DECISION = 50;

export function isEventDriven(horizon: HorizonGenome): boolean {
	return horizon.decision?.mode === "on_event";
}

/** Network inputs of a genome without signal inputs: market features, agent state, event input. */
export function marketInputDim(horizon: HorizonGenome): number {
	return FEATURE_DIM + AGENT_STATE_DIM + (isEventDriven(horizon) ? 1 : 0);
}

/**
 * Network inputs of a replayed genome: {@link marketInputDim}, plus the market
 * groups (ADR-0099) when the manifest `fields` carry them. More inputs than
 * that are signal inputs, which the caller loads.
 */
export function expectedInputDim(
	horizon: HorizonGenome,
	fields: readonly string[] | undefined
): { dim: number; marketGroups: boolean } {
	const known = new Set(fields);
	const marketGroups = MARKET_GROUP_FIELDS.every((field) => known.has(field));
	const extra = marketGroups ? MARKET_GROUP_FIELDS.length : 0;
	return { dim: marketInputDim(horizon) + extra, marketGroups };
}

/**
 * Detectors on bar `index`, from the bars closed up to and including it (the
 * decision is taken on its close): the close moved by `priceMove` over the
 * last EVENT_WINDOW bars, or the volume / its standard deviation (`volumeRatio`) reached `volumeMultiple`.
 * Genes set by FEATURE_EXTRA_EVENT_DETECTORS add three more: the top-10 book
 * imbalance reached `bookImbalance` in absolute value, the largest trade size over
 * its own 24 h mean reached `tradeMultiple` (both read from the market group inputs
 * of the step, ADR-0099), and the `maFast` and `maSlow` bar averages of the close crossed.
 * Anchored genes take the standard deviation over the last `anchorBars` bars.
 */
function fires(
	steps: readonly MarketStep[],
	index: number,
	gene: DecisionGenome,
	sums: Sums
): boolean {
	const input = (field: string) => {
		const { signals } = steps[index].features;
		return Number(
			signals[
				signals.length -
					MARKET_GROUP_FIELDS.length +
					MARKET_GROUP_FIELDS.indexOf(field)
			] ?? 0
		);
	};
	return (
		barMove(steps, index) >= gene.priceMove ||
		volumeRatio(steps, index, gene, sums) >= gene.volumeMultiple ||
		(gene.bookImbalance !== undefined &&
			Math.abs(input("OrderBook:Imbalance10")) >= gene.bookImbalance) ||
		(gene.tradeMultiple !== undefined &&
			input("Trades:MaxSize") >= gene.tradeMultiple) ||
		crossed(index, gene, sums)
	);
}

/** Prefix sums: `at(i)` is the sum of the first `i` values, so a window sum costs O(1). */
type Prefix = (end: number) => number;
interface Sums {
	price: Prefix;
	volume: Prefix;
	volumeSquare: Prefix;
}

function prefix(values: readonly number[]): Prefix {
	const sums = [0];
	for (const value of values) {
		sums.push(sums[sums.length - 1] + value);
	}
	return (end) => sums[end];
}

function buildSums(steps: readonly MarketStep[]): Sums {
	const volumes = steps.map((step) => Number(step.volume));
	const volumeShift =
		volumes.reduce((sum, value) => sum + value, 0) / (volumes.length || 1);
	// Mean removed before squaring keeps the variance stable.
	const shifted = volumes.map((volume) => volume - volumeShift);
	return {
		price: prefix(steps.map((step) => Number(step.price))),
		volume: prefix(shifted),
		volumeSquare: prefix(shifted.map((volume) => volume * volume)),
	};
}

/** The fast average of the close moved to the other side of the slow one on this bar. */
function crossed(
	index: number,
	{ maFast, maSlow }: DecisionGenome,
	{ price }: Sums
): boolean {
	if (maFast === undefined || maSlow === undefined || index < maSlow) {
		return false;
	}
	const gap = (end: number) => {
		const mean = (bars: number) =>
			(price(end + 1) - price(end + 1 - bars)) / bars;
		return Math.sign(mean(maFast) - mean(maSlow));
	};
	const before = gap(index - 1);
	const now = gap(index);
	return now !== 0 && before !== 0 && now !== before;
}

/** Whether the input mask keeps the market group `name` (no mask: every group). */
function groupOn(mask: readonly boolean[] | undefined, name: string): boolean {
	return (
		!mask ||
		mask[
			mask.length -
				MARKET_GROUPS.length +
				MARKET_GROUPS.findIndex((group) => group.name === name)
		]
	);
}

/** |close move| over the last EVENT_WINDOW bars up to `index`, 0 before the window is full. */
export function barMove(
	steps: readonly { price: number }[],
	index: number
): number {
	return index >= EVENT_WINDOW
		? Math.abs(
				Number(steps[index].price) / Number(steps[index - EVENT_WINDOW].price) -
					1
			)
		: 0;
}

/** Relative excess of the stronger detector over its threshold (ADR-0076 §5); undefined when none fires. */
export function eventStrength(
	move: number,
	volumeRatio: number,
	gene: DecisionGenome
): number | undefined {
	const strength = Math.max(
		move / gene.priceMove,
		volumeRatio / gene.volumeMultiple
	);
	return strength >= 1 ? strength - 1 : undefined;
}

/**
 * Assets allowed to decide on one bar: the `topK` strongest events, a tie going
 * to the first symbol in order. `strengths[i]` is the event of `symbols[i]`.
 */
export function strongestEvents(
	strengths: readonly (number | undefined)[],
	symbols: readonly string[],
	topK: number
): Set<number> {
	const fired = strengths.flatMap((value, idx) =>
		value === undefined ? [] : [idx]
	);
	fired.sort(
		(left, right) =>
			(strengths[right] as number) - (strengths[left] as number) ||
			symbols[left].localeCompare(symbols[right])
	);
	return new Set(fired.slice(0, topK));
}

function volumeRatio(
	steps: readonly MarketStep[],
	index: number,
	{ anchorBars }: DecisionGenome,
	sums: Sums
): number {
	if (!anchorBars) {
		return Number(steps[index].features.candle.volumeRatio);
	}
	const from = index + 1 - anchorBars;
	const sum = sums.volume(index + 1) - sums.volume(from);
	const square = sums.volumeSquare(index + 1) - sums.volumeSquare(from);
	const variance = (square - (sum * sum) / anchorBars) / (anchorBars - 1);
	const std = anchorBars < 2 || variance <= 0 ? 0 : Math.sqrt(variance);
	return std > 1e-10 ? Number(steps[index].volume) / std : 0;
}

/**
 * Absolute bar number of each step: its open time over the bar interval (the
 * smallest gap between two steps). Steps without timestamps, or fewer than
 * two, fall back to their index.
 */
function barNumbers(steps: readonly MarketStep[]): number[] {
	const times = steps.map((step) => step.timestamp ?? Number.NaN);
	let interval = Number.POSITIVE_INFINITY;
	for (let index = 1; index < times.length; index++) {
		const gap = times[index] - times[index - 1];
		interval = gap > 0 ? Math.min(interval, gap) : interval;
	}
	return Number.isFinite(interval) && !times.some(Number.isNaN)
		? times.map((time) => Math.round(time / interval))
		: steps.map((_, index) => index);
}

/**
 * Bars the agent decides on, in order: the bars whose absolute bar number
 * (open time / interval) is a multiple of `frameSkip`, so training, replay
 * and a live sliding window decide on the same bars whatever their first
 * bar; or in `on_event` mode the bars where a detector fires, at least
 * `minGap` bars after the previous decision. With `anchorBars`, that chain
 * restarts at each absolute multiple of it, and a series decides only from the
 * first such boundary with `anchorBars` bars behind: two series sharing that
 * history decide on the same bars. `inputMask`: the genome's, which silences
 * the detectors of its masked-off groups.
 */
export function decisionBars(
	steps: readonly MarketStep[],
	horizon: HorizonGenome,
	inputMask?: readonly boolean[]
): number[] {
	const bars: number[] = [];
	const decision = horizon.decision;
	if (!(decision && isEventDriven(horizon))) {
		for (const [index, bar] of barNumbers(steps).entries()) {
			if (bar % horizon.frameSkip === 0) {
				bars.push(index);
			}
		}
		return bars;
	}
	// A detector reading a masked-off group never fires.
	const gene: DecisionGenome = {
		...decision,
		bookImbalance: groupOn(inputMask, "order-book")
			? decision.bookImbalance
			: undefined,
		tradeMultiple: groupOn(inputMask, "trades")
			? decision.tradeMultiple
			: undefined,
	};
	const { anchorBars } = gene;
	const numbers = anchorBars ? barNumbers(steps) : [];
	const segmentOf = (index: number) =>
		anchorBars ? Math.floor(numbers[index] / anchorBars) : 0;
	const sums = buildSums(steps);
	let last = Number.NEGATIVE_INFINITY;
	let ready = !anchorBars;
	for (let index = 0; index < steps.length; index++) {
		if (anchorBars && index > 0 && segmentOf(index) !== segmentOf(index - 1)) {
			last = Number.NEGATIVE_INFINITY;
			ready = index >= anchorBars;
		}
		if (
			ready &&
			index - last >= gene.minGap &&
			fires(steps, index, gene, sums)
		) {
			bars.push(index);
			last = index;
		}
	}
	return bars;
}

/** Bars since the previous decision, the first one counting as a long gap. */
export function barsSinceDecision(
	bars: readonly number[],
	rank: number
): number {
	return rank === 0
		? MAX_BARS_SINCE_DECISION
		: Math.min(bars[rank] - bars[rank - 1], MAX_BARS_SINCE_DECISION);
}

/** `barsSince` as the network input, in [-1, 1]; undefined stays undefined (every-bar genomes). */
export function barsSinceInput(barsSince?: number): number | undefined {
	return barsSince === undefined
		? undefined
		: (2 * barsSince) / MAX_BARS_SINCE_DECISION - 1;
}

/**
 * One episode over all the bars: the agent plays on its decision bars, and
 * every bar adds its PnL change to `pnlCurve` (0 on a bar it skips: the move
 * lands on the next decision). Shared by the trainer's evaluation and the
 * replay of a published model (ADR-0079 §3). `bars` is the decision bars of
 * the same steps, horizon and mask, to compute once for many episodes.
 */
export function playEpisode<Step extends MarketStep>(
	...args: Parameters<typeof playEpisodeSliced<Step>>
): { pnl: number; bars: number[] } {
	return drain(playEpisodeSliced(...args));
}

/** {@link playEpisode} paused every {@link SLICE_BARS} bars. */
export function* playEpisodeSliced<Step extends MarketStep>(
	steps: readonly Step[],
	horizon: HorizonGenome,
	agent: {
		step(step: Step, barsSince?: number): void;
		/** PnL of the wallet, marked to `mark`'s price when given. */
		pnl(mark?: Step): number;
	},
	pnlCurve: number[],
	inputMask?: readonly boolean[],
	bars = decisionBars(steps, horizon, inputMask)
): Sliced<{ pnl: number; bars: number[] }> {
	const eventDriven = isEventDriven(horizon);
	let rank = 0;
	const startPnl = agent.pnl();
	let lastPnl = startPnl;
	for (let index = 0; index < steps.length; index++) {
		let pnl = lastPnl;
		if (bars[rank] === index) {
			agent.step(
				steps[index],
				eventDriven ? barsSinceDecision(bars, rank) : undefined
			);
			rank++;
			pnl = agent.pnl();
		} else if (index === steps.length - 1) {
			// The last bar marks the wallet to its close even without a decision.
			pnl = agent.pnl(steps[index]);
		}
		pnlCurve.push(pnl - lastPnl);
		lastPnl = pnl;
		if (index % SLICE_BARS === SLICE_BARS - 1) {
			yield;
		}
	}
	return { pnl: lastPnl - startPnl, bars };
}
