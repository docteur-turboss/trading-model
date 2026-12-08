import { describe, expect, it } from "@jest/globals";
import { DlqEvent } from "@trading-model/contracts/dlq-events";
import { RiskEvent } from "@trading-model/contracts/risk-events";
import { TrainingEvent } from "@trading-model/contracts/training-events";

import {
	EVENT_VALIDATORS,
	MESSAGE_PAYLOAD_SCHEMA,
} from "../../src/messages/schemas/message-payload.schema";

describe("training and DLQ events", () => {
	const model = {
		symbol: "BTCUSDT",
		generation: 3,
		fitness: 1,
		sharpe: 1,
		avgPnl: 1,
		maxDrawdown: 0,
		evaluatedOn: "test",
		agentId: "a",
		version: "20261112T000000Z-0123456789ab",
		sha256: "a".repeat(64),
		gaControl: {
			populationSize: 1,
			elitismFraction: 0.1,
			survivorFraction: 0.1,
			episodesPerIndividual: 1,
			selectionType: "tournament",
			fitnessType: "sharpe",
		},
		network: {
			inputDim: 1,
			outputDim: 1,
			hiddenLayers: [{ neurons: 1, activation: "relu" }],
		},
		rl: {
			gamma: 1,
			learningRate: 1,
			epsilonStart: 1,
			epsilonMin: 0,
			epsilonDecay: 1,
		},
	};

	it("covers every event type", () => {
		const types = [
			...Object.values(TrainingEvent),
			...Object.values(DlqEvent),
			...Object.values(RiskEvent),
		];
		expect(types.every((t) => t in EVENT_VALIDATORS)).toBe(true);
	});

	it("accepts training.model.published, also without version/sha256 (rc.1 publisher), refuses a malformed sha256", () => {
		const type = "training.model.published";
		expect(
			MESSAGE_PAYLOAD_SCHEMA.safeParse({ type, data: model }).success
		).toBe(true);
		const { sha256: _s, version: _v, ...rc1 } = model;
		expect(MESSAGE_PAYLOAD_SCHEMA.safeParse({ type, data: rc1 }).success).toBe(
			true
		);
		expect(
			MESSAGE_PAYLOAD_SCHEMA.safeParse({
				type,
				data: { ...model, sha256: "zz" },
			}).success
		).toBe(false);
		// The ADR-0069 verdict reaches subscribers instead of being stripped.
		const marked = MESSAGE_PAYLOAD_SCHEMA.safeParse({
			type,
			data: { ...model, admissible: false },
		});
		expect((marked.data?.data as any)?.admissible).toBe(false);
	});

	it("accepts dlq.entry.added", () => {
		const data = { entryId: "1", topic: null, reason: null, actor: null };
		expect(
			MESSAGE_PAYLOAD_SCHEMA.safeParse({ type: "dlq.entry.added", data })
				.success
		).toBe(true);
	});

	it.each([
		[
			RiskEvent.OrderTransitioned,
			{
				clientOrderId: "rx-1",
				symbol: "BTCUSDT",
				status: "filled",
				reason: null,
			},
		],
		[
			RiskEvent.KillSwitchEngaged,
			{ scope: "global", symbol: null, reason: "drawdown", actor: "system" },
		],
		[
			RiskEvent.KillSwitchRearmed,
			{ scope: "symbol", symbol: "BTCUSDT", reason: "checked", actor: "owner" },
		],
	])("accepts %s with its mode and refuses it without", (type, fields) => {
		const parse = (data: object) =>
			MESSAGE_PAYLOAD_SCHEMA.safeParse({ type, data }).success;
		expect(parse({ ...fields, mode: "paper" })).toBe(true);
		expect(parse(fields)).toBe(false);
	});
});
