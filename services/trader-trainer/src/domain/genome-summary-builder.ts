import { actionLabels } from "@trading-model/model-runtime/agent/action-mapper";
import type { ManifestGenome } from "@trading-model/model-runtime/model-manifest";
import {
	type Fitness,
	NonNegativeInt,
	SharpeRatio,
} from "@trading-model/primitives/primitives";
import type {
	GenomeFitnessMeta,
	LamarckGenome,
} from "./genetic-algorithm/genome";
import type { DeepReadonly } from "./genetic-algorithm/shared-types";
import type { ModelManifest } from "./model-artifact";
import type { BestAgentSummary } from "./training-state";

/** A trained genome or the one a manifest stores: both carry the genes the summary shows. */
type GenomeGenes = ManifestGenome | DeepReadonly<LamarckGenome>;

function genesSummary(
	genome: GenomeGenes
): Pick<BestAgentSummary, "gaControl" | "network" | "rl"> {
	const { gaControl, network, rl } = genome;
	return {
		gaControl: {
			populationSize: gaControl.population.size,
			elitismFraction: gaControl.population.elitismFraction,
			survivorFraction: gaControl.population.survivorFraction,
			episodesPerIndividual: gaControl.evaluation.episodesPerIndividual,
			selectionType: gaControl.selectionType,
			fitnessType: gaControl.fitnessType,
		},
		network: {
			inputDim: network.inputDim,
			outputDim: network.outputDim,
			...(network.actionSet && { actions: actionLabels(network.actionSet) }),
			hiddenLayers: network.hiddenLayers.map((layer) => ({
				neurons: layer.neurons,
				activation: layer.activation,
			})),
		},
		rl: {
			gamma: rl.gamma,
			learningRate: rl.learningRate,
			epsilonStart: rl.discretePolicy.epsilonStart,
			epsilonMin: rl.discretePolicy.epsilonMin,
			epsilonDecay: rl.discretePolicy.epsilonDecay,
		},
	};
}

export function buildSummary(
	genome: DeepReadonly<LamarckGenome>,
	fitness: Fitness,
	fitnessMeta?: GenomeFitnessMeta
): BestAgentSummary {
	// Bar-by-bar PnL when the evaluation recorded it, else the episode PnLs.
	const curve = fitnessMeta?.pnlCurve ?? fitnessMeta?.rawScores;
	// Annualised x sqrt(bars per year), comparable across timeframes; per bar
	// when the data carried no timestamps.
	const perYear = fitnessMeta?.pnlCurve ? fitnessMeta.barsPerYear : undefined;
	return {
		id: String(genome.id),
		generation: NonNegativeInt.of(genome.generation),
		fitness,
		sharpe: SharpeRatio.of(
			curve ? curve.sharpe() * Math.sqrt(perYear ?? 1) : 0
		),
		avgPnl: fitnessMeta?.rawScores ? fitnessMeta.rawScores.mean() : 0,
		maxDrawdown: curve ? curve.maxDrawdown() : 0,
		evaluatedOn: fitnessMeta?.evaluatedOn ?? "validation",
		...genesSummary(genome),
	};
}

/** Summary of a stored version: metrics from the manifest, genes from its genome. */
export function summaryFromManifest(manifest: ModelManifest): BestAgentSummary {
	const { genome, metrics } = manifest;
	return {
		id: String(genome.id),
		generation: metrics.generation as BestAgentSummary["generation"],
		fitness: metrics.fitness as Fitness,
		sharpe: SharpeRatio.of(metrics.sharpe),
		avgPnl: metrics.avgPnl,
		maxDrawdown: metrics.maxDrawdown,
		evaluatedOn: metrics.evaluatedOn ?? "validation",
		...genesSummary(genome),
	};
}
