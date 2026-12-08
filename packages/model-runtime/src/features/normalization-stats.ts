/** Online running mean and standard deviation for z-score normalisation. */
export class NormalizationStats {
	private _count = 0;
	private _mean = 0;
	private _m2 = 0;

	update(value: number): void {
		this._count++;
		const delta = value - this._mean;
		this._mean += delta / this._count;
		const delta2 = value - this._mean;
		this._m2 += delta * delta2;
	}

	getMean(): number {
		return this._mean;
	}

	getStd(): number {
		return this._count < 2 ? 0 : Math.sqrt(this._m2 / (this._count - 1));
	}

	/** Normalise `value` to z-score using current running statistics. */
	normalize(value: number): number {
		const std = this.getStd();
		if (std < 1e-10) {
			return 0;
		}
		return (value - this._mean) / std;
	}

	/** Checkpoint format, also the manifest `normalization`. */
	toJSON(): { count: number; mean: number; m2: number } {
		return { count: this._count, mean: this._mean, m2: this._m2 };
	}

	static fromJSON(data: {
		count: number;
		mean: number;
		m2: number;
	}): NormalizationStats {
		const ns = new NormalizationStats();
		ns._count = data.count;
		ns._mean = data.mean;
		ns._m2 = data.m2;
		return ns;
	}
}
