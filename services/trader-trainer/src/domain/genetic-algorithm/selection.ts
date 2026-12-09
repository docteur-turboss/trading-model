import type { LamarckGenome, PopMember } from "./genome";

/**
 * Tournament selection: the fittest of `tournamentK` members drawn with
 * replacement from `population` (evaluated PopMembers).
 */
export function selectParent(
	population: PopMember[],
	rng: () => number,
	tournamentK = 3
): LamarckGenome {
	const draw = () => population[Math.floor(rng() * population.length)];
	let best = draw();
	for (let i = 1; i < tournamentK; i++) {
		const challenger = draw();
		if (challenger.fitness > best.fitness) {
			best = challenger;
		}
	}
	return best.genome;
}
