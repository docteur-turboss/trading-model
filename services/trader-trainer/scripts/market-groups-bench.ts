/**
 * Measures FEATURE_MARKET_INPUT_GROUPS (ADR-0099) on real 1 min candles (scripts/fetch-klines.ts): per
 * symbol and seed, the real GA with the input mask trains without then with the groups; test is the
 * newest 20 % (ADR-0068). No order book has a public history: that group reads zeros. A data file
 * with trades (`fetch-klines.ts ... trades`) measures the `trades` group alone: groups on in both
 * arms, its inputs zeros then real.
 *
 *   bun scripts/market-groups-bench.ts --data btc.json,eth.json [--seeds 3] [--population 20] [--generations 10]
 */
import { readFileSync } from "node:fs";
import { inputGroupNames } from "@trading-model/model-runtime/agent/input-mask";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { runInProcess } from "../src/application/training-session";
import { EMBARGO_STEPS } from "../src/domain/market-data/window-splitter";
import { assessAdmission } from "../src/domain/model-admission";
import { arg, mean, SESSION_SETTINGS, splitTrainValidation } from "./common";
import { type Kline, marketSteps } from "./mt4-walk-forward";

async function run(file: string, seed: number, on: boolean) {
	const data = JSON.parse(readFileSync(file, "utf8")) as {
		symbol: string;
		klines: Kline[];
		trades?: Parameters<typeof marketSteps>[3];
	};
	const marketGroups = on || data.trades !== undefined;
	const steps = marketSteps(
		TradingSymbol.of(data.symbol),
		data.klines,
		marketGroups,
		on ? data.trades : []
	);
	const testStart = Math.floor(steps.length * 0.8);
	const test = steps.slice(testStart + EMBARGO_STEPS);
	const groups = inputGroupNames([], marketGroups);
	const { bestFitnessMeta, inputMasks = [] } = await runInProcess(
		[
			{
				id: data.symbol,
				symbol: data.symbol,
				...splitTrainValidation(steps.slice(0, testStart)),
				test,
			},
		],
		{
			...SESSION_SETTINGS,
			generations: Number(arg("generations", "10")),
			populationSize: Number(arg("population", "20")),
			seedOffset: seed,
			inputGroups: groups,
		}
	);
	const verdict = assessAdmission(bestFitnessMeta, test, 1);
	const active = groups.map(
		(name, group) =>
			`${name} ${mean(inputMasks.map((mask) => Number(mask[group]))).toFixed(2)}`
	);
	return [
		data.symbol,
		seed,
		on ? "with" : "without",
		bestFitnessMeta?.rawScores.mean().toFixed(3),
		bestFitnessMeta?.trades,
		verdict ? (verdict.admissible ? "yes" : "no") : "none",
		active.join(", "),
	];
}

async function main(): Promise<void> {
	console.log(
		"| symbol | seed | groups | test fitness (PnL) | trades | admission | share of the final population with the group active |\n| --- | --- | --- | --- | --- | --- | --- |"
	);
	for (const file of arg("data").split(",")) {
		for (let seed = 0; seed < Number(arg("seeds", "3")); seed++) {
			for (const marketGroups of [false, true]) {
				const row = await run(file, seed, marketGroups);
				console.log(`| ${row.join(" | ")} |`);
			}
		}
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
