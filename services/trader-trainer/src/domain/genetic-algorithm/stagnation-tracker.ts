import type { GenomeFitnessMeta, PopMember } from "./genome";

export class StagnationTracker {
	private _bestFitness = Number.NEGATIVE_INFINITY;
	private _stagnation = 0;
	private readonly _efficiencyHistory: number[] = [];

	track(
		popWithMeta: PopMember[],
		avgEff: number
	): GenomeFitnessMeta | undefined {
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
		return best.fitnessMeta;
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
