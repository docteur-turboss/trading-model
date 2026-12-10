import { CircuitState } from "@trading-model/primitives/circuit-state";
import {
	DurationMs,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";

/** Open for COOLDOWN_MS after FAILURE_THRESHOLD failures, then one half-open probe. */
const FAILURE_THRESHOLD = 5;
const COOLDOWN_MS = DurationMs.of(30_000);

/** Closed / open / half-open state of one target; holds no timers, state is derived from the clock on each call. */
export class CircuitStateMachine {
	protected _failures = 0;
	protected _openUntil: UnixTimestamp = 0 as UnixTimestamp;
	/** While in the future, the half-open probe is in flight: other callers see OPEN. */
	protected _probeUntil: UnixTimestamp = 0 as UnixTimestamp;

	/** Half-open lets one caller through (the probe); the others see OPEN until its result or the cooldown. */
	check(): CircuitState {
		const now = UnixTimestamp.now();
		const state = this.getState(now);
		if (state !== CircuitState.HALF_OPEN) {
			return state;
		}
		if (this._probeUntil > now) {
			return CircuitState.OPEN;
		}
		this._probeUntil = UnixTimestamp.add(now, COOLDOWN_MS);
		return state;
	}

	getState(now?: number): CircuitState {
		const effectiveNow = now ?? UnixTimestamp.now();
		if (this._openUntil > effectiveNow) {
			return CircuitState.OPEN;
		}
		if (this._openUntil > 0) {
			return CircuitState.HALF_OPEN;
		}
		return CircuitState.CLOSED;
	}

	/** A failure during the half-open probe reopens the circuit; otherwise it opens at the threshold. */
	recordFailure(): void {
		this._probeUntil = 0 as UnixTimestamp;
		this._failures++;
		if (this._openUntil > 0 || this._failures >= FAILURE_THRESHOLD) {
			this._openUntil = UnixTimestamp.add(UnixTimestamp.now(), COOLDOWN_MS);
		}
	}

	recordSuccess(): void {
		this._probeUntil = 0 as UnixTimestamp;
		this._failures = 0;
		this._openUntil = 0 as UnixTimestamp;
	}
}
