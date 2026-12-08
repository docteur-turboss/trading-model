import { describe, expect, it } from "@jest/globals";
import { deadLetterError } from "@trading-model/messaging-client/shared/errors";
import {
	type SequenceNumber,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import {
	classifyDeliveryError,
	DlqReason,
	ErrorActionType,
	MAX_RETRIES,
} from "../../../src/bus/delivery-error-classifier";
import { createMockMessage } from "../../fixtures/broker.fixture";

const transient = new Error("Transient error");

function params() {
	return createMockMessage("x", { emittedAt: UnixTimestamp.now() });
}

describe("classifyDeliveryError", () => {
	it("should dead-letter a DeadLetterError at once with its reason", () => {
		expect(
			classifyDeliveryError(
				deadLetterError("rejected", {
					reason: DlqReason.RejectedBySubscriber,
				}),
				1 as SequenceNumber,
				params()
			)
		).toEqual({
			action: ErrorActionType.DLQ,
			reason: DlqReason.RejectedBySubscriber,
		});
	});

	it("should retry an at-least-once failure below the retry budget", () => {
		expect(
			classifyDeliveryError(transient, 1 as SequenceNumber, params())
		).toEqual({ action: ErrorActionType.RETRY });
	});

	it("should dead-letter an at-least-once failure once the budget is spent", () => {
		expect(
			classifyDeliveryError(
				transient,
				MAX_RETRIES as unknown as SequenceNumber,
				params()
			)
		).toEqual({
			action: ErrorActionType.DLQ,
			reason: DlqReason.MaxRetriesExceeded,
		});
	});
});
