import { describe, expect, it } from "@jest/globals";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { Cash } from "@trading-model/primitives/primitives";
import {
	EVAL_EPSILON,
	evalPhase,
} from "../../../../src/domain/genetic-algorithm/evaluation-phase";
import { evaluateGenomeAllWindows } from "../../../../src/domain/genetic-algorithm/evaluation-pipeline";
import { computeFitness } from "../../../../src/domain/genetic-algorithm/evaluation-utils";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { GenerationProcessor } from "../../../../src/domain/genetic-algorithm/generation-processor";
import type { MarketStep } from "../../../../src/domain/genetic-algorithm/genome";
import {
	createGAControlGenome,
	FitnessType,
} from "../../../../src/domain/genetic-algorithm/genome-control";
import type { RLBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import {
	type Genome,
	marketStep,
	stubBackend,
} from "../../../support/ga-fixtures";

/** Bar PnL changes: the volatile strategy earns more, the steady one is smoother. */
const VOLATILE = [10, -6];
const STEADY = [1, 0.8];

const steps = (count: number): MarketStep[] =>
	Array.from({ length: count }, (_u, idx) => marketStep([], 100 + idx));

const genome = () => createDefaultGenome("g0_0") as Genome;

const WINDOW_SETS = [{ id: "w1", train: steps(4), validation: steps(6) }];

/** A backend whose wallet PnL follows `deltas` cyclically, one per step. */
function scriptedBackend(deltas: number[]): RLBackend {
	let pnl = 0;
	let stepCount = 0;
	return stubBackend({
		step: () => {
			pnl += deltas[stepCount++ % deltas.length];
			// The training reward is not the PnL: fitness must not read it.
			return { reward: 1_000, action: 1, state: new Float32Array(3) };
		},
		getPnL: () => Cash.of(pnl),
		resetEpisode: () => {
			pnl = 0;
			stepCount = 0;
		},
	});
}

/** Even-indexed genomes trade the volatile way, odd ones the steady way. */
function backendFor(genome: Genome): RLBackend {
	const index = Number(String(genome.id).split("_").pop());
	return scriptedBackend(index % 2 === 0 ? VOLATILE : STEADY);
}

describe("computeFitness", () => {
	it.each([
		[FitnessType.TotalPnl, (e: EpisodeScores) => e.mean(), "episodes"],
		[FitnessType.Sharpe, (c: EpisodeScores) => c.sharpe(), "curve"],
		[FitnessType.Sortino, (c: EpisodeScores) => c.sortino(), "curve"],
		[FitnessType.Calmar, (c: EpisodeScores) => c.calmar(), "curve"],
		[FitnessType.Composite, (c: EpisodeScores) => c.composite(), "curve"],
	])("%s reads the %s", (type, metric, source) => {
		const pnl = { episodePnl: [4, -1, 6], pnlCurve: [2, -3, 1, 4, -1, 0.5] };
		const scores = new EpisodeScores(
			source === "episodes" ? pnl.episodePnl : pnl.pnlCurve
		);

		expect(computeFitness(type, pnl)).toBeCloseTo(metric(scores));
	});

	it("scores 0 without any episode", () => {
		expect(
			computeFitness(FitnessType.Sharpe, { episodePnl: [], pnlCurve: [] })
		).toBe(0);
	});
});

describe("evaluation reads the wallet PnL, not the shaped reward", () => {
	it("builds the episode PnL and the bar curve from getPnL", async () => {
		const result = await evaluateGenomeAllWindows(genome(), WINDOW_SETS, () =>
			scriptedBackend(STEADY)
		);

		expect(result.meta.rawScores.length).toBe(10);
		for (const episodePnl of result.meta.rawScores.values) {
			expect(episodePnl).toBeCloseTo(5.4);
		}
		expect(result.meta.pnlCurve?.length).toBe(60);
		expect(result.objectives.avgPnl).toBeCloseTo(5.4);
	});
});

describe("fitnessType drives the published genome (ADR-0025)", () => {
	async function runOneGeneration(fitnessType: FitnessType) {
		const processor = new GenerationProcessor({
			windowSets: [{ id: "w1", train: steps(4), validation: steps(20) }],
			backendFactory: backendFor,
		});
		const ctrl = createGAControlGenome();
		processor.initialise({
			...ctrl,
			population: { ...ctrl.population, size: 4 as never },
			fitnessType,
		});
		await processor.runGeneration();
		return processor;
	}

	it("publishes the volatile genome under total_pnl and the steady one under sharpe", async () => {
		const byPnl = (await runOneGeneration(FitnessType.TotalPnl)).archiveBest;
		const bySharpe = (await runOneGeneration(FitnessType.Sharpe)).archiveBest;

		expect(byPnl?.genome.id).toMatch(/_[02]$/);
		expect(bySharpe?.genome.id).toMatch(/_[13]$/);
		expect(byPnl?.meta?.efficiencyScore).not.toBe(
			bySharpe?.meta?.efficiencyScore
		);
	});

	it("keeps both trade-offs on the Pareto front whatever the fitness type", async () => {
		const processor = await runOneGeneration(FitnessType.Sharpe);

		const ids = ((processor as any)._archive.members as { id: string }[]).map(
			(genome) => genome.id
		);
		expect(ids.some((id) => /_[02]$/.test(id))).toBe(true);
		expect(ids.some((id) => /_[13]$/.test(id))).toBe(true);
	});
});

describe("evaluation protocol", () => {
	it("evaluates at a fixed small epsilon on one backend, not the training schedule", async () => {
		const seen: number[] = [];
		expect(genome().rl.discretePolicy.epsilonStart).toBe(1);

		await evaluateGenomeAllWindows(genome(), WINDOW_SETS, (evaluated) => {
			seen.push(evaluated.rl.discretePolicy.epsilonStart);
			return scriptedBackend(STEADY);
		});

		// the training backend keeps the genome's schedule
		expect(seen).toEqual([1, EVAL_EPSILON]);
	});

	it("plays one greedy pass when asked, whatever episodesPerIndividual", () => {
		const seen: number[] = [];
		const pnl = evalPhase({
			genome: genome(),
			validationData: steps(6),
			greedy: true,
			backendFactory: (evaluated) => {
				seen.push(evaluated.rl.discretePolicy.epsilonStart);
				return scriptedBackend(STEADY);
			},
		});

		expect(seen).toEqual([0]);
		expect(pnl.episodePnl).toHaveLength(1);
	});
});
