import { beforeEach, describe, expect, test } from "@jest/globals";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import {
	MAX_ARCHIVE_MEMBERS,
	ParetoArchive,
} from "../../../../src/domain/genetic-algorithm/pareto/archive";
import type { ObjectiveVector } from "../../../../src/domain/genetic-algorithm/pareto/domination";
import { dominates } from "../../../../src/domain/genetic-algorithm/pareto/domination";
import { buildPopulationMeta } from "../../../../src/domain/genetic-algorithm/pareto/nsga2";

const vec = (
	avgPnl: number,
	sharpe: number,
	negFlops: number
): ObjectiveVector => ({ avgPnl, sharpe, negFlops });
const STRONG = vec(10, 2, -100);
const WEAK = vec(5, 1, -200);

describe("dominates", () => {
	test.each([
		["a is better everywhere", STRONG, WEAK, true],
		["b is better everywhere", WEAK, STRONG, false],
		["vectors are equal", WEAK, WEAK, false],
		["each is better somewhere", vec(10, 0.5, -100), vec(5, 2, -100), false],
		["a ties but is worse once", vec(5, 1, -100), vec(5, 1, -50), false],
	])("when %s", (_label, a, b, expected) => {
		expect(dominates(a, b)).toBe(expected);
	});
});

describe("buildPopulationMeta", () => {
	test.each([
		["nothing", [], []],
		["a single element", [STRONG], [0]],
		["a dominated chain", [STRONG, WEAK, vec(3, 0.5, -300)], [0, 1, 2]],
		["a tied best front", [STRONG, STRONG, WEAK], [0, 0, 1]],
		["trade-offs", [vec(100, 1, -100), vec(50, 2, -200)], [0, 0]],
		["identical objectives", [WEAK, WEAK, WEAK], [0, 0, 0]],
		[
			"a constant objective (range 0)",
			[vec(10, 1, -100), vec(5, 1, -50), vec(0, 1, -10)],
			[0, 0, 0],
		],
	])("ranks %s", (_label, objectives, ranks) => {
		const meta = buildPopulationMeta(objectives);
		expect(meta.paretoRank).toEqual(ranks);
		expect(meta.crowdingDist).toHaveLength(objectives.length);
	});

	test("crowding distance is Infinity at the edges, finite inside a front", () => {
		expect(buildPopulationMeta([STRONG]).crowdingDist[0]).toBe(
			Number.POSITIVE_INFINITY
		);
		const meta = buildPopulationMeta([
			vec(0, 0, 0),
			vec(10, 2, -100),
			vec(5, 1, -50),
		]);
		expect(meta.crowdingDist[0]).toBe(Number.POSITIVE_INFINITY);
		expect(meta.crowdingDist[1]).toBe(Number.POSITIVE_INFINITY);
		expect(meta.crowdingDist[2]).toBeGreaterThan(0);
		expect(meta.crowdingDist[2]).toBeLessThan(Number.POSITIVE_INFINITY);
	});

	test("breaks objective ties by ascending index inside a front", () => {
		// Indices 1 and 2 tie on both objectives: the stable sorts keep them in
		// front order, so the lower index gets the larger crowding distance.
		const meta = buildPopulationMeta([
			vec(1, 4, 0),
			vec(2, 3, 0),
			vec(2, 3, 0),
			vec(3, 1, 0),
		]);
		expect(meta.paretoRank).toEqual([0, 0, 0, 0]);
		expect(meta.crowdingDist[1]).toBeCloseTo(0.5 + 2 / 3, 10);
		expect(meta.crowdingDist[2]).toBeCloseTo(0.5 + 1 / 3, 10);
	});
});

describe("ParetoArchive", () => {
	let archive: ParetoArchive;
	beforeEach(() => {
		archive = new ParetoArchive();
	});
	const add = (
		objective: ObjectiveVector,
		fitness = 0,
		genome = createDefaultGenome("g")
	) => archive.update([genome], [objective], [{ fitness }]);

	test("starts empty", () => {
		expect(archive.members).toEqual([]);
	});

	test("accepts non-dominated solutions", () => {
		const genomes = [createDefaultGenome("g1"), createDefaultGenome("g2")];
		const objectives = [vec(10, 0.5, -100), vec(5, 2, -200)];
		expect(archive.update(genomes, objectives)).toBe(true);
		expect(archive.members).toHaveLength(2);
	});

	test("rejects dominated solutions", () => {
		expect(add(STRONG)).toBe(true);
		expect(add(WEAK)).toBe(false);
		expect(archive.members).toHaveLength(1);
	});

	test("evicts archive members dominated by a new candidate", () => {
		const winner = createDefaultGenome("g2");
		add(WEAK);
		expect(add(STRONG, 0, winner)).toBe(true);
		expect(archive.members).toHaveLength(1);
		expect(archive.members[0]).toBe(winner);
	});

	test("ignores a candidate with the same objective vector as a member", () => {
		const first = createDefaultGenome("g1");
		add(STRONG, 1, first);
		expect(add({ ...STRONG }, 5)).toBe(false);
		expect(archive.members).toHaveLength(1);
		expect(archive.best()?.genome).toBe(first);
	});

	test("stays bounded over generations and keeps the highest fitness", () => {
		const best = createDefaultGenome("best");
		add(vec(0, 0, 0), 1, best);
		// Trade-offs: none of these dominates another.
		for (let gen = 1; gen <= 3 * MAX_ARCHIVE_MEMBERS; gen++) {
			add(vec(gen, -gen, 0));
		}
		expect(archive.members).toHaveLength(MAX_ARCHIVE_MEMBERS);
		expect(archive.best()?.genome).toBe(best);
	});

	test("a member dropped past the cap still rejects what it dominates", () => {
		for (let idx = 1; idx <= MAX_ARCHIVE_MEMBERS; idx++) {
			add(vec(idx, -idx, 0), 1);
		}
		add(vec(100, -100, 0), 0); // lowest fitness: dropped at once

		expect(add(vec(99.5, -100, 0), 99)).toBe(false);
		expect(archive.best()?.fitness).toBe(1);
	});
});
