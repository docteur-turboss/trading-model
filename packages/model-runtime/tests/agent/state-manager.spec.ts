import { describe, expect, it } from "@jest/globals";
import StateManager from "../../src/agent/state-manager";

describe("StateManager", () => {
	it.each([
		[{}, 1],
		[{ epsilonStart: 0.5 }, 0.5],
	])("%j starts at %p and resets to it", (cfg, start) => {
		const sm = new StateManager(cfg);
		expect(sm.getEpsilon()).toBe(start);

		sm.decayEpsilon();
		expect(sm.getEpsilon()).toBeLessThan(start);
		sm.resetEpsilon();

		expect(sm.getEpsilon()).toBe(start);
	});

	it("decays by the configured rate down to the floor", () => {
		const sm = new StateManager({ epsilonMin: 0.5, epsilonDecay: 0.9 });
		sm.decayEpsilon();
		expect(sm.getEpsilon()).toBeCloseTo(0.9, 5);

		for (let i = 0; i < 100; i++) {
			sm.decayEpsilon();
		}

		expect(sm.getEpsilon()).toBe(0.5);
	});

	it("floors at 0.01 by default", () => {
		const sm = new StateManager();

		for (let i = 0; i < 2000; i++) {
			sm.decayEpsilon();
		}

		expect(sm.getEpsilon()).toBe(0.01);
	});
});
