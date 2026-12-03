import type { ObjectiveVector } from "./domination";
import { buildDominationMatrix } from "./domination";

export interface PopulationMeta {
	objectives: ObjectiveVector[];
	paretoRank: number[];
	crowdingDist: number[];
}

function _findInitialFront(dominated: Int32Array, length: number): number[] {
	return Array.from({ length }, (_unused, index) => index).filter(
		(idx) => dominated[idx] === 0
	);
}

function _buildNextFront(
	current: number[],
	dominates: number[][],
	dominated: Int32Array
): number[] {
	const next: number[] = [];
	for (const i of current) {
		for (const j of dominates[i]) {
			if (--dominated[j] === 0) {
				next.push(j);
			}
		}
	}
	return next;
}

function computeParetoFronts(
	dominated: Int32Array,
	dominates: number[][],
	length: number
): number[][] {
	const fronts: number[][] = [];
	let current = _findInitialFront(dominated, length);

	while (current.length > 0) {
		fronts.push(current);
		current = _buildNextFront(current, dominates, dominated);
	}

	return fronts;
}

function assignRanks(fronts: number[][], length: number): number[] {
	const ranks = new Array<number>(length).fill(0);
	for (let rank = 0; rank < fronts.length; rank++) {
		for (const idx of fronts[rank]) {
			ranks[idx] = rank;
		}
	}
	return ranks;
}

function nondominatedSortExact(objectives: ObjectiveVector[]): number[] {
	const { dominated, dominates } = buildDominationMatrix(objectives);
	const fronts = computeParetoFronts(dominated, dominates, objectives.length);
	return assignRanks(fronts, objectives.length);
}

function _setInfiniteCrowding(indices: number[], crowding: number[]): void {
	for (const idx of indices) {
		crowding[idx] = Number.POSITIVE_INFINITY;
	}
}

function _sortIndicesByObjective(
	indices: number[],
	key: keyof ObjectiveVector,
	objectives: ObjectiveVector[]
): number[] {
	return [...indices].sort(
		(left, right) => objectives[left][key] - objectives[right][key]
	);
}

function _computeCrowdingRange(
	sorted: number[],
	key: keyof ObjectiveVector,
	objectives: ObjectiveVector[]
): number {
	return (
		objectives[sorted[sorted.length - 1]][key] - objectives[sorted[0]][key]
	);
}

function _computeCrowdingForObjective(
	key: keyof ObjectiveVector,
	objectives: ObjectiveVector[],
	crowding: number[],
	indices: number[]
): void {
	const sorted = _sortIndicesByObjective(indices, key, objectives);
	crowding[sorted[0]] = Number.POSITIVE_INFINITY;
	crowding[sorted[sorted.length - 1]] = Number.POSITIVE_INFINITY;
	const range = _computeCrowdingRange(sorted, key, objectives);
	if (range === 0) {
		return;
	}
	for (let mid = 1; mid < sorted.length - 1; mid++) {
		crowding[sorted[mid]] +=
			(objectives[sorted[mid + 1]][key] - objectives[sorted[mid - 1]][key]) /
			range;
	}
}

function assignCrowding(
	indices: number[],
	objectives: ObjectiveVector[],
	crowding: number[]
): void {
	if (indices.length <= 2) {
		_setInfiniteCrowding(indices, crowding);
		return;
	}
	for (const idx of indices) {
		crowding[idx] = 0;
	}
	for (const key of [
		"avgPnl",
		"sharpe",
		"negFlops",
	] as (keyof ObjectiveVector)[]) {
		_computeCrowdingForObjective(key, objectives, crowding, indices);
	}
}

function _assignCrowdingForAllFronts(
	paretoRank: number[],
	objectives: ObjectiveVector[],
	crowdingDist: number[]
): void {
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
}

export function buildPopulationMeta(
	objectives: ObjectiveVector[]
): PopulationMeta {
	const count = objectives.length;
	const paretoRank = nondominatedSortExact(objectives);
	const crowdingDist = new Array<number>(count).fill(0);
	_assignCrowdingForAllFronts(paretoRank, objectives, crowdingDist);
	return { objectives, paretoRank, crowdingDist };
}
