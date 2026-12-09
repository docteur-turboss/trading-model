import { describe, expect, it } from "@jest/globals";
import { deadLetterError } from "@trading-model/messaging-client/shared/errors";
import {
	type SequenceNumber,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import {
	classifyDeliveryError,
	DlqReason,
	MAX_RETRIES,
} from "../../../src/bus/delivery-error-classifier";
import { createMockMessage } from "../../fixtures/broker.fixture";

const transient = new Error("Transient error");

function params() {
	return createMockMessage("x", { emittedAt: UnixTimestamp.now() });
}

describe("classifyDeliveryError", () => {
	it.each([
		[
			"a DeadLetterError at once with its reason",
			deadLetterError("rejected", { reason: DlqReason.RejectedBySubscriber }),
			1,
			DlqReason.RejectedBySubscriber,
		],
		["nothing below the retry budget (retry)", transient, 1, undefined],
		[
			"a failure once the budget is spent",
			transient,
			MAX_RETRIES,
			DlqReason.MaxRetriesExceeded,
		],
	])("should dead-letter %s", (_name, err, attempt, reason) => {
		expect(
			classifyDeliveryError(err, attempt as SequenceNumber, params())
		).toBe(reason);
	});
});
