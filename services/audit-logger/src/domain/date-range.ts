/** A pair of earliest/latest timestamps. */
export interface DateBounds<TValue> {
	earliest: TValue | null;
	latest: TValue | null;
}
