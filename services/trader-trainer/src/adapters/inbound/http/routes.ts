import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { toJsonWire } from "@trading-model/runtime-http/json-wire";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { Router } from "express";
import type { Trainer } from "../../../application/trainer";
import { portfolioOf } from "../../../domain/genetic-algorithm/allocator";
import { summarizeModel } from "../../../domain/model-artifact";
import type { ModelArtifactStorePort } from "../../../domain/ports/model-artifact-store.port";
import { TRAINER_API } from "./api-routes";

/** 200 `{ data }`; `toJsonWire` keeps Sets as arrays. */
function ok(data: unknown) {
	return sendResponse(JSON.stringify({ data }, toJsonWire), HTTP_STATUS.OK);
}

function notFound(error: string) {
	return sendResponse({ error }, HTTP_STATUS.NOT_FOUND);
}

/** Read routes of the trainer (TRAINER_API). */
export const TRAINER_ROUTES = (
	trainer: Trainer,
	{ models }: { models: ModelArtifactStorePort }
): Router => {
	const router = Router();

	mountRoute(router, TRAINER_API.bestAgent, () => {
		const agent = trainer.getBestAgentSummary();
		if (!agent) {
			return notFound("No trained agent available at the moment.");
		}
		return ok({
			agent,
			training: trainer.isTraining(),
			symbol: trainer.getCurrentSymbol(),
			generation: trainer.getGeneration(),
		});
	});

	mountRoute(router, TRAINER_API.trainingStatus, () =>
		ok({
			...trainer.getProgress(),
			training: trainer.isTraining(),
			symbol: trainer.getCurrentSymbol(),
			generation: trainer.getGeneration(),
		})
	);

	mountRoute(router, TRAINER_API.trainingAgents, () => {
		const agents = [];
		for (const [symbol, snapshot] of trainer.getAllSnapshots()) {
			const agent = snapshot.buildBestAgentSummary();
			if (agent) {
				agents.push({
					symbol,
					agent,
					training:
						trainer.isTraining() && trainer.getCurrentSymbol() === symbol,
					generation: snapshot.generation,
				});
			}
		}
		return ok({
			agents,
			training: trainer.isTraining(),
			currentSymbol: trainer.getCurrentSymbol(),
		});
	});

	mountRoute(
		router,
		TRAINER_API.trainingAgent,
		async ({ params: { symbol } }) => {
			const snapshot = trainer.getSnapshotForSymbol(symbol);
			if (!snapshot) {
				return notFound(`No trained agent for symbol ${symbol}.`);
			}
			const agent = snapshot.buildBestAgentSummary();
			if (!agent) {
				return notFound("No trained agent available at the moment.");
			}
			const latest = await models.latest(String(symbol));
			return ok({
				symbol,
				agent,
				training: trainer.isTraining() && trainer.getCurrentSymbol() === symbol,
				generation: snapshot.generation,
				model: latest ? summarizeModel(latest) : null,
			});
		}
	);

	mountRoute(router, TRAINER_API.listModels, async ({ params }) =>
		ok(await models.list(params.symbol))
	);

	mountRoute(router, TRAINER_API.getModel, async ({ params }) => {
		const manifest = await models.manifest(params.symbol, params.version);
		return manifest ? ok(manifest) : notFound("No such model version.");
	});

	mountRoute(router, TRAINER_API.getAllocation, async ({ params }) => {
		const allocation = await models.allocation(params.symbol, params.version);
		return allocation
			? ok(allocation)
			: notFound("No allocation for this version.");
	});

	mountRoute(router, TRAINER_API.getPortfolio, async ({ params }) => {
		const trace = await models.allocation(params.symbol, params.version);
		const portfolio = trace && portfolioOf(trace);
		return portfolio
			? ok(portfolio)
			: notFound("No simulated portfolio for this version.");
	});

	return router;
};
