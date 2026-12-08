import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import type { MarketStep } from "../src/domain/genetic-algorithm/genome";
import { FitnessType } from "../src/domain/genetic-algorithm/genome-control";
import { EMBARGO_STEPS } from "../src/domain/market-data/window-splitter";

/** Settings of one offline session on a window the script split itself. */
export const SESSION_SETTINGS = {
	validationSplit: 0.2,
	testSplit: 0,
	walkForwardFolds: 1,
	timeBudgetMs: 3_600_000,
	episodesPerIndividual: 10,
	fitnessType: FitnessType.TotalPnl,
};

/** Value of `--name` in `argv`, else `fallback`; throws when neither exists. */
export function arg(
	name: string,
	fallback?: string,
	argv: string[] = process.argv
): string {
	const idx = argv.indexOf(`--${name}`);
	const value = idx >= 0 ? argv[idx + 1] : fallback;
	if (value === undefined) {
		throw new Error(`missing --${name}`);
	}
	return value;
}

export const mean = (values: number[]) => new EpisodeScores(values).mean();

/** 80 % train, then an embargo, then validation. */
export function splitTrainValidation(steps: MarketStep[]): {
	train: MarketStep[];
	validation: MarketStep[];
} {
	const split = Math.floor(steps.length * 0.8);
	return {
		train: steps.slice(0, split),
		validation: steps.slice(split + EMBARGO_STEPS),
	};
}
