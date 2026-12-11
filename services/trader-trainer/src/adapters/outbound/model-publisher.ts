import { randomUUID } from "node:crypto";
import { TrainingEvent } from "@trading-model/contracts/training-events";
import type BusClient from "@trading-model/messaging-client";
import { CorrelationId, MessageId } from "@trading-model/primitives/primitives";
import { getBusCorrelationId } from "@trading-model/runtime-http/correlation-id";
import type { TradingSymbol } from "../../domain/market-data-types";
import type {
	ModelPublisherPort,
	StoredModelRef,
} from "../../domain/ports/model-publisher.port";
import type { BestAgentSummary } from "../../domain/training-state";

export class ModelPublisher implements ModelPublisherPort {
	constructor(private readonly _bus: Pick<BusClient, "publish">) {}

	async publish(
		symbol: TradingSymbol,
		summary: BestAgentSummary,
		stored: StoredModelRef
	): Promise<void> {
		const { actions: _actions, ...network } = summary.network;
		const payload = {
			version: stored.version,
			sha256: stored.sha256,
			symbol,
			generation: summary.generation,
			fitness: summary.fitness,
			sharpe: summary.sharpe,
			avgPnl: summary.avgPnl,
			maxDrawdown: summary.maxDrawdown,
			evaluatedOn: summary.evaluatedOn,
			admissible: stored.admissible,
			minSharpe: stored.minSharpe,
			agentId: summary.id,
			gaControl: summary.gaControl,
			network,
			rl: summary.rl,
			...(stored.role && { role: stored.role }),
		};

		await this._bus.publish(TrainingEvent.ModelPublished, payload, {
			requireSubscriber: true,
			// Same (symbol, version) = same id: audit and bus drop a republication.
			messageId: MessageId.of(`${symbol}:${stored.version}`),
			causationId: CorrelationId.of(randomUUID()),
			correlationId: getBusCorrelationId() ?? CorrelationId.of(randomUUID()),
		});
	}
}
