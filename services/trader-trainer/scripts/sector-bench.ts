/**
 * Measures ADR-0076 step 4 (FEATURE_SECTOR_MANAGER) on real candles
 * (scripts/fetch-klines.ts), the symbols forming one sector: per seed, one
 * analyst per symbol then the manager over them, as the trainer does; both
 * replayed by the evaluator's `replaySectors` on the next `test` candles,
 * which no training saw (ADR-0068). The reference is the untrained
 * equal-weight manager (decision 2 on #3171): equal weights, exposure output 1,
 * same analysts, same simulator. Groups separated by `;` measure ADR-0076
 * step 5 (FEATURE_ALLOCATOR): one manager per group, then the allocator over
 * them, against the untrained allocator (zero weights: equal sector shares,
 * same limits, so the same exposure cap).
 *
 *   bun scripts/sector-bench.ts --data a.json,b.json,...[;c.json,...] --out seed0.json [--seed 0]
 *     [--vector] [--window 2000] [--test 1500: ADR-0069 needs 1440 bars] [--population 20] [--generations 30]
 *     [--leverage 1;1.5;2: groups only, one more allocator per maxLeverage, hedge 0.25, under the limits]
 *   bun scripts/sector-bench.ts --merge seed0.json,seed1.json,seed2.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import {
	type AllocatorLimits,
	replaySectors,
	type SectorNetwork,
} from "@trading-model/model-runtime/sector-replay";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import {
	ALLOCATOR_RISK_LIMITS,
	type AllocatorSector,
	runAllocatorSession,
} from "../src/domain/genetic-algorithm/allocator";
import {
	analystFitness,
	runAnalystSession,
} from "../src/domain/genetic-algorithm/analyst";
import type { LamarckGenome } from "../src/domain/genetic-algorithm/genome";
import { SIMULATOR_PARAMS } from "../src/domain/genetic-algorithm/rl-backend";
import { runManagerSession } from "../src/domain/genetic-algorithm/sector-manager";
import { EMBARGO_STEPS } from "../src/domain/market-data/window-splitter";
import { meetsThresholds } from "../src/domain/model-admission";
import { arg, mean, SESSION_SETTINGS, splitTrainValidation } from "./common";
import { type Kline, marketSteps, toCandle } from "./mt4-walk-forward";

type Replay = ReturnType<typeof replaySectors>;

interface SeedResult {
	seed: number;
	symbols: string[];
	/** Rank correlation of each analyst's expected class with the realised return, test segment. */
	analystTest: number[];
	/** Weighted volatility error of each vector analyst's fitness, test segment (0: distribution). */
	analystPenalty: number[];
	manager: Replay;
	equalWeight: Replay;
	/** Groups only: the allocator trained and clipped under the drawdown and VaR limits. */
	limited?: Replay;
	/** `--leverage`: the limited allocator retrained at each maxLeverage (ADR-0076 §8). */
	leveraged?: Record<string, Replay>;
}

/** ADR-0069 thresholds a replay can be held to (no trade count: a manager always holds). */
const admissible = (run: Replay) => meetsThresholds(run, run.maxDrawdown);

async function measure(seed: number): Promise<SeedResult> {
	const window = Number(arg("window", "2000"));
	const test = Number(arg("test", "1500"));
	const settings = {
		...SESSION_SETTINGS,
		generations: Number(arg("generations", "30")),
		populationSize: Number(arg("population", "20")),
		seedOffset: seed,
		signalVector: process.argv.includes("--vector"),
	};
	const groups = arg("data")
		.split(";")
		.map((group) =>
			group.split(",").map((file) => {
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
			})
		);
	const analystTest: number[] = [];
	const analystPenalty: number[] = [];
	const sectors: (AllocatorSector & {
		manager: LamarckGenome;
		assets: Parameters<typeof replaySectors>[0]["sectors"][number]["assets"];
	})[] = [];
	for (const sets of groups) {
		const analysts = [];
		for (const { windowSet } of sets) {
			analysts.push(await runAnalystSession([windowSet], settings));
		}
		for (const [idx, run] of analysts.entries()) {
			const segment = sets[idx].windowSet.test;
			const correlation = analystFitness(run.bestGenome, segment, false);
			analystTest.push(correlation);
			analystPenalty.push(
				correlation - analystFitness(run.bestGenome, segment)
			);
		}
		const genomes = analysts.map((run) => run.bestGenome);
		const windowSets = sets.map((set) => set.windowSet);
		const { bestGenome } = await runManagerSession(
			windowSets,
			genomes,
			settings
		);
		sectors.push({
			windowSets,
			analysts: genomes,
			manager: bestGenome,
			assets: sets.map((set, idx) => ({
				symbol: set.symbol,
				analyst: {
					genome: genomes[idx],
					weights: Float32Array.from(genomes[idx].trainedWeights ?? []),
				},
				candles: set.candles,
			})),
		});
	}
	const net = (genome: LamarckGenome) => ({
		genome,
		weights: Float32Array.from(genome.trainedWeights ?? []),
	});
	const replay = (
		manager: SectorNetwork,
		allocator?: SectorNetwork,
		enforced: AllocatorLimits = limits
	) =>
		replaySectors({
			sectors: sectors.map((sector) => ({
				assets: sector.assets,
				manager: sectors.length > 1 ? net(sector.manager) : manager,
				pooling: "mean",
			})),
			allocator: allocator && { network: allocator, limits: enforced },
			watch: allocator && watched,
			testFrom: Number(groups[0][0].windowSet.test[0].timestamp),
			simulator: SIMULATOR_PARAMS,
		});
	const limits = {
		maxExposureFraction: DEFAULT_MAX_EXPOSURE_FRACTION,
		maxConcentration: 1,
	};
	const applied = { ...limits, ...ALLOCATOR_RISK_LIMITS };
	// Breaches are counted at the ADR-0097 drawdown, above the stop.
	const watched = { ...applied, maxDrawdown: 0.05 };
	const symbols = groups.map((sets) => sets.map((set) => set.symbol).join("+"));
	if (sectors.length > 1) {
		const { bestGenome } = await runAllocatorSession(sectors, limits, settings);
		const trained = net(bestGenome);
		const leveraged: Record<string, Replay> = {};
		for (const value of process.argv.includes("--leverage")
			? arg("leverage").split(";")
			: []) {
			const at = {
				...applied,
				maxLeverage: Number(value),
				maxHedgeFraction: 0.25,
			};
			const run = await runAllocatorSession(sectors, at, settings);
			leveraged[value] = replay(trained, net(run.bestGenome), at);
		}
		const equal = {
			genome: bestGenome,
			weights: new Float32Array(trained.weights.length),
		};
		return {
			seed,
			symbols,
			analystTest,
			analystPenalty,
			manager: replay(trained, trained),
			equalWeight: replay(trained, equal),
			leveraged,
			limited: replay(
				trained,
				net((await runAllocatorSession(sectors, applied, settings)).bestGenome),
				applied
			),
		};
	}
	const trained = net(sectors[0].manager);
	// Zero weights: every asset scores 0 (equal softmax weights); the last bias drives the exposure output to sigmoid(20), about 1.
	const equal = new Float32Array(trained.weights.length);
	equal[equal.length - 1] = 20;
	return {
		seed,
		symbols,
		analystTest,
		analystPenalty,
		manager: replay(trained),
		equalWeight: replay({ genome: trained.genome, weights: equal }),
	};
}

function summarise(results: SeedResult[]): void {
	console.log(
		"| graine | Sharpe gestionnaire | Sharpe poids égaux | drawdown gestionnaire (%) | drawdown poids égaux (%) | admissible gestionnaire / poids égaux | Sharpe buy and hold | corrélation de rang des analystes (test, moyenne) | pénalité volatilité (test, moyenne) |"
	);
	console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const row of results) {
		const { manager, equalWeight: equal } = row;
		console.log(
			`| ${row.seed} | ${manager.sharpe.toFixed(2)} | ${equal.sharpe.toFixed(2)} | ${(100 * manager.maxDrawdown).toFixed(2)} | ${(100 * equal.maxDrawdown).toFixed(2)} | ${admissible(manager)} / ${admissible(equal)} | ${manager.buyAndHoldSharpe.toFixed(2)} | ${mean(row.analystTest).toFixed(3)} | ${mean(row.analystPenalty).toFixed(3)} |`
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
	if (results[0].limited) {
		console.log(
			"\n| graine | Sharpe sans / avec limites | drawdown sans / avec (%) | dépassements sans / avec |\n| --- | --- | --- | --- |"
		);
		for (const { seed, manager, limited } of results) {
			if (limited) {
				console.log(
					`| ${seed} | ${manager.sharpe.toFixed(2)} / ${limited.sharpe.toFixed(2)} | ${(100 * manager.maxDrawdown).toFixed(2)} / ${(100 * limited.maxDrawdown).toFixed(2)} | ${manager.limitBreaches} / ${limited.limitBreaches} |`
				);
			}
		}
	}
	if (results[0].leveraged && Object.keys(results[0].leveraged).length > 0) {
		console.log(
			"\n| graine | maxLeverage | Sharpe | drawdown (%) | dépassements | admissible |\n| --- | --- | --- | --- | --- | --- |"
		);
		for (const { seed, leveraged = {} } of results) {
			for (const [value, run] of Object.entries(leveraged)) {
				console.log(
					`| ${seed} | ${value} | ${run.sharpe.toFixed(2)} | ${(100 * run.maxDrawdown).toFixed(2)} | ${run.limitBreaches} | ${admissible(run)} |`
				);
			}
		}
	}
	const step = results[0].symbols.length > 1 ? 5 : 4;
	console.log(
		`Critère ADR-0076 étape ${step} : ${beats && admissionOk && results.length >= 3 ? "atteint" : "non atteint"}`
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
