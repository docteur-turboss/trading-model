import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { FitnessType } from "../../src/domain/genetic-algorithm/genome-control";
import type { TrainingSettings } from "../../src/domain/training-settings";

export const SETTINGS: TrainingSettings = {
	validationSplit: 0.2,
	testSplit: 0.15,
	walkForwardFolds: 1,
	generations: 10,
	populationSize: 5,
	timeBudgetMs: 60_000,
	episodesPerIndividual: 2,
	fitnessType: FitnessType.TotalPnl,
};

/** A best agent summary as the trainer builds it. */
export const AGENT = {
	id: "g-1",
	generation: 3,
	fitness: 1.2,
	sharpe: 0.8,
	avgPnl: 12.5,
	maxDrawdown: 3.5,
	evaluatedOn: "test",
	gaControl: {
		populationSize: 5,
		elitismFraction: 0.1,
		survivorFraction: 0.5,
		episodesPerIndividual: 2,
		selectionType: "tournament",
		fitnessType: "sharpe",
	},
	network: {
		inputDim: 32,
		outputDim: 3,
		hiddenLayers: [{ neurons: 16, activation: "relu" }],
	},
	rl: {
		gamma: 0.99,
		learningRate: 0.001,
		epsilonStart: 1,
		epsilonMin: 0.05,
		epsilonDecay: 0.995,
	},
};

export async function listen(app: Express) {
	const server = await new Promise<Server>((resolve) => {
		const started: Server = app.listen(0, () => resolve(started));
	});
	return {
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}
