import { describe, expect, it } from "@jest/globals";
import {
	deadLetterError,
	unavailableError,
} from "@trading-model/messaging-client/shared/errors";
import type { SequenceNumber } from "@trading-model/primitives/primitives";
import {
	classifyDeliveryError,
	DlqReason,
	MAX_RETRIES,
} from "../../../src/bus/delivery-error-classifier";

const transient = new Error("Transient error");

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
			"nothing for an unavailable dependency, even past the budget",
			unavailableError("db down"),
			MAX_RETRIES,
			undefined,
		],
		[
			"a failure once the budget is spent",
			transient,
			MAX_RETRIES,
			DlqReason.MaxRetriesExceeded,
		],
	])("should dead-letter %s", (_name, err, attempt, reason) => {
		expect(classifyDeliveryError(err, attempt as SequenceNumber)).toBe(reason);
	});
});
