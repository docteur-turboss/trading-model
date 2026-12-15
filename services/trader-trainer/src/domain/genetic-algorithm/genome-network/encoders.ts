import type { EncoderGenome } from "./types";

/**
 * Encoders of the groups the mask keeps (FEATURE_SHARED_ENCODERS): a cut group gets none, so no
 * parameter. Without a mask the whole input is one group, `0`.
 */
export function encodersOfMask(
	mask: boolean[] | undefined,
	geneOf: (group: number) => EncoderGenome | undefined
): Record<string, EncoderGenome> {
	const encoders: Record<string, EncoderGenome> = {};
	(mask ?? [true]).forEach((active, group) => {
		const gene = active ? geneOf(group) : undefined;
		if (gene) {
			encoders[group] = { ...gene };
		}
	});
	return encoders;
}
