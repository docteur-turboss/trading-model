export class NumericRange {
	readonly lo: number;
	readonly hi: number;

	constructor(lo: number, hi: number) {
		if (lo > hi) {
			throw new RangeError(`NumericRange: lo (${lo}) must be <= hi (${hi})`);
		}
		this.lo = lo;
		this.hi = hi;
	}
}
