import type { ObjectiveVector } from "./domination";
import { buildDominationMatrix } from "./domination";

export interface PopulationMeta {
	objectives: ObjectiveVector[];
	paretoRank: number[];
	crowdingDist: number[];
}

function nondominatedSortExact(objectives: ObjectiveVector[]): number[] {
	const { dominated, dominates } = buildDominationMatrix(objectives);
	const ranks = new Array<number>(objectives.length).fill(0);
	let front = ranks.flatMap((_, idx) => (dominated[idx] === 0 ? [idx] : []));
	for (let rank = 0; front.length > 0; rank++) {
		const next: number[] = [];
		for (const i of front) {
			ranks[i] = rank;
			for (const j of dominates[i]) {
				if (--dominated[j] === 0) {
					next.push(j);
				}
			}
		}
		front = next;
	}
	return ranks;
}

function assignCrowding(
	indices: number[],
	objectives: ObjectiveVector[],
	crowding: number[]
): void {
	if (indices.length <= 2) {
		for (const idx of indices) {
			crowding[idx] = Number.POSITIVE_INFINITY;
		}
		return;
	}
	for (const idx of indices) {
		crowding[idx] = 0;
	}
	for (const key of ["avgPnl", "sharpe", "negFlops"] as const) {
		const sorted = [...indices].sort(
			(left, right) => objectives[left][key] - objectives[right][key]
		);
		const first = sorted[0];
		const last = sorted[sorted.length - 1];
		crowding[first] = Number.POSITIVE_INFINITY;
		crowding[last] = Number.POSITIVE_INFINITY;
		const range = objectives[last][key] - objectives[first][key];
		if (range === 0) {
			continue;
		}
		for (let mid = 1; mid < sorted.length - 1; mid++) {
			crowding[sorted[mid]] +=
				(objectives[sorted[mid + 1]][key] - objectives[sorted[mid - 1]][key]) /
				range;
		}
	}
}

export function buildPopulationMeta(
	objectives: ObjectiveVector[]
): PopulationMeta {
	const paretoRank = nondominatedSortExact(objectives);
	const crowdingDist = new Array<number>(objectives.length).fill(0);
	// One pass buckets indices by rank, ascending inside each front.
	const fronts: number[][] = [];
	paretoRank.forEach((rank, index) => {
		fronts[rank] ??= [];
		fronts[rank].push(index);
	});
	for (const front of fronts) {
		if (front) {
			assignCrowding(front, objectives, crowdingDist);
		}
	}
	return { objectives, paretoRank, crowdingDist };
}
