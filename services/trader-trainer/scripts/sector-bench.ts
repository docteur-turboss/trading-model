/**
 * Measures ADR-0076 step 4 (FEATURE_SECTOR_MANAGER) on real candles
 * (scripts/fetch-klines.ts), the symbols forming one sector: per seed, one
 * analyst per symbol then the manager over them, as the trainer does; both
 * replayed by the evaluator's `replaySectors` on the next `test` candles,
 * which no training saw (ADR-0068). The reference is the untrained
 * equal-weight manager (decision 2 on #3171): equal weights, exposure output 1,
 * same analysts, same simulator.
 *
 *   bun scripts/sector-bench.ts --data a.json,b.json,... --out seed0.json [--seed 0]
 *     [--window 2000] [--test 1500: ADR-0069 needs 1440 bars] [--population 20] [--generations 30]
 *   bun scripts/sector-bench.ts --merge seed0.json,seed1.json,seed2.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
	replaySectors,
	type SectorNetwork,
} from "@trading-model/model-runtime/sector-replay";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { runAnalystSession } from "../src/domain/genetic-algorithm/analyst";
import { SIMULATOR_PARAMS } from "../src/domain/genetic-algorithm/rl-backend";
import { runManagerSession } from "../src/domain/genetic-algorithm/sector-manager";
import { EMBARGO_STEPS } from "../src/domain/market-data/window-splitter";
import { ADMISSION_THRESHOLDS } from "../src/domain/model-admission";
import { arg, mean, SESSION_SETTINGS, splitTrainValidation } from "./common";
import { type Kline, marketSteps, toCandle } from "./mt4-walk-forward";

type Replay = ReturnType<typeof replaySectors>;

interface SeedResult {
	seed: number;
	symbols: string[];
	/** Rank correlation of each analyst's expected class with the realised return, test segment. */
	analystTest: number[];
	manager: Replay;
	equalWeight: Replay;
}

/** ADR-0069 thresholds a replay can be held to (no trade count: a manager always holds). */
const admissible = (run: Replay) =>
	run.sharpe >= ADMISSION_THRESHOLDS.minSharpe &&
	run.sortino >= ADMISSION_THRESHOLDS.minSortino &&
	run.calmar >= ADMISSION_THRESHOLDS.minCalmar &&
	run.maxDrawdown <= ADMISSION_THRESHOLDS.maxDrawdown &&
	run.sharpe > run.buyAndHoldSharpe;

async function measure(seed: number): Promise<SeedResult> {
	const window = Number(arg("window", "2000"));
	const test = Number(arg("test", "1500"));
	const settings = {
		...SESSION_SETTINGS,
		generations: Number(arg("generations", "30")),
		populationSize: Number(arg("population", "20")),
		seedOffset: seed,
	};
	const sets = arg("data")
		.split(",")
		.map((file) => {
			const data = JSON.parse(readFileSync(file, "utf8")) as {
				symbol: string;
				klines: Kline[];
			};
			const symbol = TradingSymbol.of(data.symbol);
			const klines = data.klines.slice(-(window + test));
			const steps = marketSteps(symbol, klines);
			return {
				symbol: data.symbol,
				candles: klines.map((kline) => toCandle(symbol, kline)),
				windowSet: {
					id: data.symbol,
					...splitTrainValidation(steps.slice(0, -test)),
					test: steps.slice(-test + EMBARGO_STEPS),
				},
			};
		});
	const analysts = [];
	for (const { windowSet } of sets) {
		analysts.push(await runAnalystSession([windowSet], settings));
	}
	const genomes = analysts.map((run) => run.bestGenome);
	const { bestGenome } = await runManagerSession(
		sets.map((set) => set.windowSet),
		genomes,
		settings
	);
	const replay = (manager: SectorNetwork) =>
		replaySectors({
			sectors: [
				{
					assets: sets.map((set, idx) => ({
						symbol: set.symbol,
						analyst: {
							genome: genomes[idx],
							weights: Float32Array.from(genomes[idx].trainedWeights ?? []),
						},
						candles: set.candles,
					})),
					manager,
					pooling: "mean",
				},
			],
			testFrom: Number(sets[0].windowSet.test[0].timestamp),
			simulator: SIMULATOR_PARAMS,
		});
	const weights = Float32Array.from(bestGenome.trainedWeights ?? []);
	// Zero weights: every asset scores 0 (equal softmax weights); the last bias drives the exposure output to sigmoid(20), about 1.
	const equal = new Float32Array(weights.length);
	equal[equal.length - 1] = 20;
	return {
		seed,
		symbols: sets.map((set) => set.symbol),
		analystTest: analysts.map((run) => run.bestFitness),
		manager: replay({ genome: bestGenome, weights }),
		equalWeight: replay({ genome: bestGenome, weights: equal }),
	};
}

function summarise(results: SeedResult[]): void {
	console.log(
		"| graine | Sharpe gestionnaire | Sharpe poids égaux | drawdown gestionnaire (%) | drawdown poids égaux (%) | admissible gestionnaire / poids égaux | Sharpe buy and hold | corrélation de rang des analystes (test, moyenne) |"
	);
	console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const row of results) {
		const { manager, equalWeight: equal } = row;
		console.log(
			`| ${row.seed} | ${manager.sharpe.toFixed(2)} | ${equal.sharpe.toFixed(2)} | ${(100 * manager.maxDrawdown).toFixed(2)} | ${(100 * equal.maxDrawdown).toFixed(2)} | ${admissible(manager)} / ${admissible(equal)} | ${manager.buyAndHoldSharpe.toFixed(2)} | ${mean(row.analystTest).toFixed(3)} |`
		);
	}
	const beats = results.every(
		(row) =>
			row.manager.sharpe > row.equalWeight.sharpe &&
			row.manager.maxDrawdown <= row.equalWeight.maxDrawdown
	);
	const admitted = (pick: (row: SeedResult) => Replay) =>
		results.filter((row) => admissible(pick(row))).length;
	const managerAdmitted = admitted((row) => row.manager);
	const equalAdmitted = admitted((row) => row.equalWeight);
	// 0 admissible on both sides tells nothing: inconclusive, never "not worse" (as step 1)
	const conclusive = managerAdmitted + equalAdmitted > 0;
	const admissionOk = conclusive && managerAdmitted >= equalAdmitted;
	const gains = results.map(
		(row) => row.manager.sharpe - row.equalWeight.sharpe
	);
	console.log(
		`\n${results.length} graines, ${results[0].symbols.join(", ")}. Gestionnaire meilleur en Sharpe et drawdown sur chaque graine: ${beats ? "oui" : "non"}. Gain de Sharpe moyen ${mean(gains).toFixed(2)} (min ${Math.min(...gains).toFixed(2)}, max ${Math.max(...gains).toFixed(2)}). Admissibles ${managerAdmitted} contre ${equalAdmitted} (ADR-0069, pas pire: ${admissionOk ? "oui" : conclusive ? "non" : "non concluant: aucun admissible"}).`
	);
	console.log(
		`Critère ADR-0076 étape 4 : ${beats && admissionOk && results.length >= 3 ? "atteint" : "non atteint"}`
	);
}

if (process.argv.includes("--merge")) {
	summarise(
		arg("merge")
			.split(",")
			.map((file) => JSON.parse(readFileSync(file, "utf8")) as SeedResult)
	);
} else {
	measure(Number(arg("seed", "0")))
		.then((result) => writeFileSync(arg("out"), JSON.stringify(result)))
		.catch((err: unknown) => {
			console.error(err);
			process.exit(1);
		});
}
