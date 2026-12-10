export const { composeImage } =
	require("../../../../scripts/compose-image.cjs") as {
		composeImage: (service: string) => string;
	};

/** Polls until `check` is truthy, or fails after `timeoutMs`. */
export async function eventually(
	check: () => unknown,
	timeoutMs = 60_000,
	intervalMs = 200
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error(`condition not met within ${timeoutMs} ms`);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
