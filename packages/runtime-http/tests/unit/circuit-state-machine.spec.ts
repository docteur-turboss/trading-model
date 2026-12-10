import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { CircuitState } from "@trading-model/primitives/circuit-state";
import { CircuitStateMachine } from "../../src/circuit-state-machine";

/** Opens after 5 failures, for 30 s. */
function opened() {
	const csm = new CircuitStateMachine();
	for (let i = 0; i < 5; i++) {
		expect(csm.getState()).toBe(CircuitState.CLOSED);
		csm.recordFailure();
	}
	return csm;
}

/** An opened machine whose cooldown elapsed. */
function cooledDown() {
	const csm = opened();
	jest.advanceTimersByTime(30_001);
	return csm;
}

describe("CircuitStateMachine", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it("should start closed, open at the threshold and close on success", () => {
		expect(new CircuitStateMachine().check()).toBe(CircuitState.CLOSED);
		const csm = opened();
		expect(csm.getState()).toBe(CircuitState.OPEN);
		csm.recordSuccess();
		expect(csm.getState()).toBe(CircuitState.CLOSED);
	});

	it("should reopen on a half-open failure", () => {
		const csm = cooledDown();
		expect(csm.getState()).toBe(CircuitState.HALF_OPEN);
		csm.recordFailure();
		expect(csm.getState()).toBe(CircuitState.OPEN);
	});

	it("lets one half-open probe through until its result", () => {
		const csm = cooledDown();
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
		expect(csm.check()).toBe(CircuitState.OPEN);
		csm.recordFailure();
		expect(csm.check()).toBe(CircuitState.OPEN);
		jest.advanceTimersByTime(30_001);
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
		csm.recordSuccess();
		expect(csm.check()).toBe(CircuitState.CLOSED);
	});

	it("frees the probe slot after the cooldown if no result arrives", () => {
		const csm = cooledDown();
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
		jest.advanceTimersByTime(30_001);
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
	});
});
