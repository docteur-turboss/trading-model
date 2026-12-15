/**
 * Hand-written multi-head self-attention over the analysts of one sector
 * (ADR-0076 §2, step 6). No tensor library: plain loops, groups of at most
 * `MAX_ATTENTION_TOKENS` tokens (the count² term dominates beyond).
 * Per head: Q = XWq, K = XWk, V = XWv, A = softmax(QKᵀ/√d), O = AV; the pooled
 * view is the mean over tokens of the concatenated heads, so it does not
 * depend on the order of the assets.
 */
export const MAX_ATTENTION_TOKENS = 100;

type Matrix = number[][];

export function softmax(values: readonly number[]): number[] {
	const top = Math.max(...values);
	const exps = values.map((value) => Math.exp(value - top));
	const total = exps.reduce((sum, value) => sum + value, 0);
	return exps.map((value) => value / total);
}

/** Parameters of one head: Wq, Wk, Wv, each `dim × dim`, row-major, back to back. */
const headSize = (dim: number): number => 3 * dim * dim;

export const attentionParamCount = (heads: number, dim: number): number =>
	heads * headSize(dim);

function project(
	tok: Matrix,
	wts: ArrayLike<number>,
	offset: number,
	dim: number
) {
	return tok.map((row) =>
		Array.from({ length: dim }, (_, col) =>
			row.reduce(
				(sum, val, key) => sum + val * wts[offset + key * dim + col],
				0
			)
		)
	);
}

/** Pooled view: `heads � dim` values. */
export function attentionForward(
	tok: Matrix,
	weights: ArrayLike<number>,
	heads: number
): number[] {
	const count = tok.length;
	const dim = tok[0]?.length ?? 0;
	if (count === 0 || count > MAX_ATTENTION_TOKENS) {
		throw new Error(`attention needs 1 to ${MAX_ATTENTION_TOKENS} tokens`);
	}
	if (weights.length !== attentionParamCount(heads, dim)) {
		throw new Error("attention weights do not match heads and token size");
	}
	const scale = 1 / Math.sqrt(dim);
	const pooled: number[] = [];
	for (let head = 0; head < heads; head++) {
		const base = head * headSize(dim);
		const qry = project(tok, weights, base, dim);
		const key = project(tok, weights, base + dim * dim, dim);
		const val = project(tok, weights, base + 2 * dim * dim, dim);
		const att = qry.map((qrow) =>
			softmax(
				key.map(
					(krow) =>
						qrow.reduce((sum, value, fld) => sum + value * krow[fld], 0) * scale
				)
			)
		);
		for (let fld = 0; fld < dim; fld++) {
			let sum = 0;
			for (let ti = 0; ti < count; ti++) {
				for (let tj = 0; tj < count; tj++) {
					sum += att[ti][tj] * val[tj][fld];
				}
			}
			pooled.push(sum / count);
		}
	}
	return pooled;
}
