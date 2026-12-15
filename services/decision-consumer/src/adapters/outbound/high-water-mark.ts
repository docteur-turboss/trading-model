/** The two commands used; an ioredis client fits. */
interface RedisPort {
	mget(...keys: string[]): Promise<(string | null)[]>;
	eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const PREFIX = "trading-model:decision-consumer";

/**
 * Raises the peak of one allocator version, never lowers it, and records the version as started (ADR-0076 §8).
 * Answers nil when the version was started but its peak is gone (Redis lost it).
 */
const RAISE = `
local cur = redis.call('GET', KEYS[1])
local known = redis.call('GET', KEYS[2]) == ARGV[1]
if not cur and known then return false end
local peak = ARGV[2]
if cur and tonumber(cur) >= tonumber(peak) then peak = cur end
redis.call('SET', KEYS[1], peak)
if not known then redis.call('SET', KEYS[2], ARGV[1]) end
return peak`;

/** Equity high-water mark of an allocator version, as a multiple of the allocated capital, shared by every replica (ADR-0076 §8). */
export class HighWaterMark {
	constructor(private readonly _redis: RedisPort) {}

	private _keys(version: string): [string, string] {
		return [`${PREFIX}:hwm:${version}`, `${PREFIX}:hwm-current`];
	}

	/** 1 for a version never started; `undefined` when it was started and its peak is gone (no fallback on a lower value). */
	async read(version: string): Promise<number | undefined> {
		const keys = this._keys(version);
		const [peak, current] = await this._redis.mget(...keys);
		if (peak !== null) {
			return Number(peak);
		}
		return current === version ? undefined : 1;
	}

	/** Atomic max; returns the stored peak. Throws when the version was started and its peak is gone. */
	async raise(version: string, peak: number): Promise<number> {
		const stored = await this._redis.eval(
			RAISE,
			2,
			...this._keys(version),
			version,
			String(peak)
		);
		if (stored === null) {
			throw new Error(`High-water mark of ${version} is lost`);
		}
		return Number(stored);
	}
}
