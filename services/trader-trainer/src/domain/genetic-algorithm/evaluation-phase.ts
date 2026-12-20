import {
	decisionBars,
	playEpisode,
} from "@trading-model/model-runtime/agent/decision-events";
import type { LamarckGenome, MarketStep } from "./genome";
import type { BackendFactory } from "./rl-backend";
import type { DeepReadonly } from "./shared-types";

export interface GenomeEvaluationContext {
	genome: DeepReadonly<LamarckGenome>;
	validationData: MarketStep[];
	backendFactory: BackendFactory;
	/** One greedy pass (epsilon 0), as the replay and the deployed model play. */
	greedy?: boolean;
}

/**
 * PnL of an evaluation, read from the wallet, never from the shaped reward:
 * the reward-shaping genes would otherwise let a genome rescale its own score.
 */
export interface EvaluationPnl {
	/** Final PnL of each evaluation episode. */
	episodePnl: number[];
	/**
	 * PnL change of every validation bar, episodes one after the other. A bar
	 * skipped by frameSkip or between two events counts 0: its price move lands on the next decision.
	 */
	pnlCurve: number[];
	/** Executed trades over all the episodes: 0 is a model that never trades. */
	trades?: number;
}

/**
 * Exploration while evaluating: a small fixed epsilon (the usual DQN
 * evaluation protocol), not the training schedule, which starts at
 * `epsilonStart` (1.0 by default) and would score mostly random trades. It
 * stays above 0 so the episodes differ and measure how robust the policy is.
 */
export const EVAL_EPSILON = 0.05;

export function evalPhase(ctx: GenomeEvaluationContext): EvaluationPnl {
	const { genome, validationData } = ctx;
	const numEpisodes = ctx.greedy
		? 1
		: genome.gaControl.evaluation.episodesPerIndividual;
	const epsilon = ctx.greedy ? 0 : EVAL_EPSILON;
	const episodePnl: number[] = [];
	const pnlCurve: number[] = [];

	let trades = 0;
	// One backend for all episodes: resetEpisode restores wallet and epsilon, the PRNG runs on.
	const backend = ctx.backendFactory({
		...genome,
		rl: {
			...genome.rl,
			discretePolicy: {
				...genome.rl.discretePolicy,
				epsilonStart: epsilon,
				epsilonMin: epsilon,
			},
		},
	} as DeepReadonly<LamarckGenome>);

	const bars = decisionBars(
		validationData,
		genome.rl.horizon,
		genome.network.inputMask
	);
	for (let ep = 0; ep < numEpisodes; ep++) {
		// The whole validation window, whatever the genome's maxEpisodeLength (a
		// training horizon): every genome is judged on the same bars.
		const { pnl } = playEpisode(
			validationData,
			genome.rl.horizon,
			{
				step: (step, barsSince) => {
					trades += backend.step(step, barsSince).traded ? 1 : 0;
				},
				pnl: (mark) => Number(backend.getPnL(mark?.price)),
			},
			pnlCurve,
			genome.network.inputMask,
			bars
		);
		backend.resetEpisode();
		episodePnl.push(pnl);
	}

	return { episodePnl, pnlCurve, trades };
}
