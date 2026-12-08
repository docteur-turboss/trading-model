import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { CircuitState } from "@trading-model/primitives/circuit-state";
import {
	CircuitStateMachine,
	DEFAULT_CIRCUIT_CONFIG,
} from "../../src/circuit-state-machine";

const machine = (failureThreshold: number, cooldownMs: number) =>
	new CircuitStateMachine({
		failureThreshold,
		cooldownMs: cooldownMs as never,
	});

/** A machine opened by one failure, its 1 s cooldown elapsed. */
function cooledDown() {
	const csm = machine(1, 1000);
	csm.recordFailure();
	jest.advanceTimersByTime(1001);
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
		const csm = machine(3, 60_000);
		expect(csm.check()).toBe(CircuitState.CLOSED);
		for (let i = 0; i < 3; i++) {
			expect(csm.getState()).toBe(CircuitState.CLOSED);
			csm.recordFailure();
		}
		expect(csm.getState()).toBe(CircuitState.OPEN);
		csm.recordSuccess();
		expect(csm.getState()).toBe(CircuitState.CLOSED);
	});

	it("should reopen on a half-open failure with the default config", () => {
		const csm = new CircuitStateMachine(DEFAULT_CIRCUIT_CONFIG);
		for (let i = 0; i < 5; i++) {
			csm.recordFailure();
		}
		jest.advanceTimersByTime(30_001);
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
		jest.advanceTimersByTime(1001);
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
		csm.recordSuccess();
		expect(csm.check()).toBe(CircuitState.CLOSED);
	});

	it("frees the probe slot after the cooldown if no result arrives", () => {
		const csm = cooledDown();
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
		jest.advanceTimersByTime(1001);
		expect(csm.check()).toBe(CircuitState.HALF_OPEN);
	});
});
