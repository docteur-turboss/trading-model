/** The two commands used; an ioredis client fits. */
interface RedisPort {
	mget(...keys: string[]): Promise<(string | null)[]>;
	eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const PREFIX = "trading-model:decision-consumer";

/**
 * Raises the peak of one allocator version, never lowers it, stores the followed equity of the newest bar, and records the
 * version as started (ADR-0076 §8). Answers nil when the version was started but its peak is gone (Redis lost it).
 */
const RAISE = `
local cur = redis.call('GET', KEYS[1])
local known = redis.call('GET', KEYS[2]) == ARGV[1]
if not cur and known then return false end
local peak = ARGV[4]
if cur and tonumber(cur) >= tonumber(peak) then peak = cur end
redis.call('SET', KEYS[1], peak)
local eq = redis.call('GET', KEYS[3])
local stored = eq and tonumber(string.match(eq, '^(%d+) ')) or -1
if tonumber(ARGV[2]) > stored then redis.call('SET', KEYS[3], ARGV[2] .. ' ' .. ARGV[3]) end
if not known then redis.call('SET', KEYS[2], ARGV[1]) end
return peak`;

/** Followed state of an allocator version: equity after `bar` and its high-water mark, multiples of the allocated capital. */
export interface HighWaterState {
	peak: number;
	equity: number;
	bar: number;
}

/** Equity and high-water mark of an allocator version, shared by every replica (ADR-0076 §8). */
export class HighWaterMark {
	constructor(private readonly _redis: RedisPort) {}

	private _keys(version: string): [string, string, string] {
		return [
			`${PREFIX}:hwm:${version}`,
			`${PREFIX}:hwm-current`,
			`${PREFIX}:hwm-equity:${version}`,
		];
	}

	/** Start (1, 1) for a version never started; `undefined` when it was started and its state is gone (no fallback on a lower value). */
	async read(version: string): Promise<HighWaterState | undefined> {
		const [peak, current, equity] = await this._redis.mget(
			...this._keys(version)
		);
		if (peak === null && equity === null) {
			return current === version ? undefined : { peak: 1, equity: 1, bar: 0 };
		}
		if (peak === null || equity === null) {
			return undefined;
		}
		const [bar, value] = equity.split(" ");
		return { peak: Number(peak), equity: Number(value), bar: Number(bar) };
	}

	/** Atomic max of the peak; the equity is kept only when `bar` is newer. Throws when the version was started and its peak is gone. */
	async update(version: string, state: HighWaterState): Promise<number> {
		const stored = await this._redis.eval(
			RAISE,
			3,
			...this._keys(version),
			version,
			String(state.bar),
			String(state.equity),
			String(state.peak)
		);
		if (stored === null) {
			throw new Error(`High-water mark of ${version} is lost`);
		}
		return Number(stored);
	}
}
