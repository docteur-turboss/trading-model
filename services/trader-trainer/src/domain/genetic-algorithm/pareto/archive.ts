import type { GenomeFitnessMeta, LamarckGenome } from "../genome";
import type { DeepReadonly } from "../shared-types";
import type { ObjectiveVector } from "./domination";
import { dominates, sameVector } from "./domination";

/** Scalar fitness (run's fitness type) of an archived genome, when known. */
export interface ArchiveScore {
	fitness: number;
	meta?: GenomeFitnessMeta;
}

export interface ArchiveBest extends ArchiveScore {
	genome: DeepReadonly<LamarckGenome>;
}

const UNSCORED: ArchiveScore = { fitness: Number.NEGATIVE_INFINITY };

/**
 * Members kept at most: each holds its weights and a PnL curve of up to 4.4 MB.
 * Past it the lowest fitness leaves, so {@link ParetoArchive.best} stays; its
 * objective vector stays on the front, so admission is as without the cap.
 */
export const MAX_ARCHIVE_MEMBERS = 32;

export class ParetoArchive {
	private _members: DeepReadonly<LamarckGenome>[] = [];
	private _objs: ObjectiveVector[] = [];
	private _scores: ArchiveScore[] = [];
	/** Front points of the members dropped past the cap: three numbers each. */
	private _evicted: ObjectiveVector[] = [];

	/**
	 * `genomesOnly`: for a run that scores every member again at its end. Keeps
	 * every genome, with no cap (any one can win), and none of its `meta`.
	 */
	constructor(private readonly _genomesOnly = false) {}

	update(
		genomes: DeepReadonly<LamarckGenome>[],
		objectives: ObjectiveVector[],
		scores: ArchiveScore[] = []
	): boolean {
		let changed = false;

		for (let ci = 0; ci < genomes.length; ci++) {
			const cObj = objectives[ci];
			const covers = (aObj: ObjectiveVector) =>
				dominates(aObj, cObj) || sameVector(aObj, cObj);
			if (this._objs.some(covers) || this._evicted.some(covers)) {
				continue;
			}
			this._evicted = this._evicted.filter((obj) => !dominates(cObj, obj));

			const keep = this._members.map(
				(_, ai) => !dominates(cObj, this._objs[ai])
			);
			this._members = [
				...this._members.filter((_unused, index) => keep[index]),
				genomes[ci],
			];
			this._objs = [
				...this._objs.filter((_unused, index) => keep[index]),
				cObj,
			];
			this._scores = [
				...this._scores.filter((_unused, index) => keep[index]),
				this._kept(scores[ci] ?? UNSCORED),
			];
			this._dropLowestPastCap();
			changed = true;
		}

		return changed;
	}

	private _kept(score: ArchiveScore): ArchiveScore {
		return this._genomesOnly ? { fitness: score.fitness } : score;
	}

	private _dropLowestPastCap(): void {
		if (this._genomesOnly || this._members.length <= MAX_ARCHIVE_MEMBERS) {
			return;
		}
		let worst = 0;
		for (let idx = 1; idx < this._scores.length; idx++) {
			// `<=`: on a tie the newest leaves, as best() prefers the oldest.
			if (this._scores[idx].fitness <= this._scores[worst].fitness) {
				worst = idx;
			}
		}
		this._members = this._members.filter((_unused, index) => index !== worst);
		this._evicted.push(...this._objs.splice(worst, 1));
		this._scores.splice(worst, 1);
	}

	/**
	 * The front member with the highest fitness: the front keeps the trade-offs
	 * between objectives, the run's fitness type picks the one to publish.
	 */
	best(): ArchiveBest | undefined {
		let bestIdx = -1;
		for (let idx = 0; idx < this._members.length; idx++) {
			if (
				bestIdx < 0 ||
				this._scores[idx].fitness > this._scores[bestIdx].fitness
			) {
				bestIdx = idx;
			}
		}
		return bestIdx < 0
			? undefined
			: { genome: this._members[bestIdx], ...this._scores[bestIdx] };
	}

	get members(): DeepReadonly<LamarckGenome>[] {
		return this._members;
	}
}
