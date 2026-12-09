import { describe, expect, it } from "@jest/globals";
import { DeliveryMode } from "@trading-model/contracts/delivery-mode";
import { TrainingEvent } from "@trading-model/contracts/training-events";
import type {
	CorrelationId,
	DurationMs,
	InstanceId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { MessageMetadataBuilder } from "../../src/messages/message-metadata-builder";

const TEST_TOPIC = "test.event.created";
const TEST_PUBLISHER = {
	serviceName: ServiceInstanceName.AuditLoggerService as unknown as ServiceId,
	instanceId: "550e8400-e29b-41d4-a716-446655440000" as InstanceId,
};

function buildMinimalMetadata(): MessageMetadataBuilder {
	return new MessageMetadataBuilder(
		TEST_TOPIC as Topic,
		TrainingEvent.ModelPublished,
		TEST_PUBLISHER
	);
}

const CAUSATION = "550e8400-e29b-41d4-a716-446655440000" as CorrelationId;
const CORRELATION = "550e8400-e29b-41d4-a716-446655440001" as CorrelationId;

describe("MessageMetadataBuilder", () => {
	it("should return the metadata with delivery and ids", () => {
		const delivery = {
			mode: DeliveryMode.AtLeastOnce,
			ttl: 5000 as DurationMs,
		};
		const ids = { causationId: CAUSATION, correlationId: CORRELATION };
		expect(
			buildMinimalMetadata().setDelivery(delivery).setIds(ids).toJSON()
		).toEqual({
			topic: TEST_TOPIC,
			eventType: TrainingEvent.ModelPublished,
			schemaVersion: "1.0.0",
			publisher: TEST_PUBLISHER,
			delivery,
			...ids,
		});
	});

	it("should set only causationId without correlationId", () => {
		const result = buildMinimalMetadata()
			.setIds({ causationId: CAUSATION })
			.toJSON();
		expect(result.causationId).toBe(CAUSATION);
		expect(result.correlationId).toBeUndefined();
	});

	it.each([
		[
			"topic format",
			() =>
				new MessageMetadataBuilder(
					"no-dots" as Topic,
					TrainingEvent.ModelPublished,
					TEST_PUBLISHER
				),
		],
		[
			"delivery mode",
			() => buildMinimalMetadata().setDelivery({ mode: "invalid" } as any),
		],
		[
			"causation id",
			() => buildMinimalMetadata().setIds({ causationId: "x" as never }),
		],
		[
			"correlation id",
			() => buildMinimalMetadata().setIds({ correlationId: "x" as never }),
		],
	])("should throw on an invalid %s", (_name, build) => {
		expect(build).toThrow();
	});
});
