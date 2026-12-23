/** Mean squared error, the loss the gradient specs measure. */
export const mseLoss = (output: Float32Array, target: Float32Array): number =>
	output.reduce((sum, o, i) => sum + (target[i] - o) ** 2, 0) / output.length;
