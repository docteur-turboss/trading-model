import { randomUUID } from "node:crypto";
import { DeliveryMode } from "@trading-model/contracts/delivery-mode";
import type { MessageMetadata } from "@trading-model/contracts/message-types";
import { TrainingEvent } from "@trading-model/contracts/training-events";
import { MessageMetadataBuilder } from "@trading-model/messaging-client";
import type { createServiceBusClient } from "@trading-model/messaging-client/create-message-manager";
import {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { getBusCorrelationId } from "@trading-model/runtime-http/correlation-id";
import type { TradingSymbol } from "../../domain/market-data-types";
import type {
	ModelPublisherPort,
	StoredModelRef,
} from "../../domain/ports/model-publisher.port";
import type { BestAgentSummary } from "../../domain/training-state";

const TOPIC = Topic.of(TrainingEvent.ModelPublished);

interface PublishContext {
	trainerId: string;
	instanceId: string;
}

function buildMetadata(
	ctx: PublishContext,
	messageId: MessageId
): MessageMetadata {
	const metadata = new MessageMetadataBuilder(
		TOPIC,
		TrainingEvent.ModelPublished,
		{
			instanceId: InstanceId.of(ctx.instanceId),
			serviceName: ServiceId.of(ctx.trainerId),
		}
	)
		.setDelivery({
			mode: DeliveryMode.AtLeastOnce,
			requireSubscriber: true,
		})
		.setIds({
			causationId: CorrelationId.of(randomUUID()),
			correlationId: getBusCorrelationId() ?? CorrelationId.of(randomUUID()),
		})
		.toJSON();
	return { ...metadata, messageId };
}

export class ModelPublisher implements ModelPublisherPort {
	constructor(
		private readonly _bus: ReturnType<typeof createServiceBusClient>,
		private readonly _ctx: PublishContext
	) {}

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

		const metadata = buildMetadata(
			this._ctx,
			// Same (symbol, version) = same id: audit and bus drop a republication.
			MessageId.of(`${symbol}:${stored.version}`)
		);
		await this._bus.publish(payload, metadata);
	}
}
