import type { GenomeFitnessMeta, LamarckGenome, PopMember } from "./genome";
import type { DeepReadonly } from "./shared-types";

export interface TrackResult {
	genome: DeepReadonly<LamarckGenome>;
	meta: GenomeFitnessMeta;
}

export class StagnationTracker {
	private _bestFitness = Number.NEGATIVE_INFINITY;
	private _stagnation = 0;
	private readonly _efficiencyHistory: number[] = [];

	track(popWithMeta: PopMember[], avgEff: number): TrackResult | undefined {
		const bestScalar = Math.max(...popWithMeta.map((member) => member.fitness));
		this._efficiencyHistory.push(avgEff);
		if (!(bestScalar > this._bestFitness + 1e-6)) {
			this._stagnation++;
			return;
		}
		this._bestFitness = bestScalar;
		this._stagnation = 0;
		const best = popWithMeta.reduce((top, member) =>
			member.fitness > top.fitness ? member : top
		);
		return { genome: best.genome, meta: best.fitnessMeta };
	}

	get bestFitness(): number {
		return this._bestFitness;
	}

	get stagnation(): number {
		return this._stagnation;
	}

	get efficiencyHistory(): number[] {
		return [...this._efficiencyHistory];
	}
}
