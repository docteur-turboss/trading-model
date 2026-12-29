import { agentError } from "../errors";
import { BackpropEngine, type NnTrainingDeps } from "./backprop-engine";
import { FeedForwardEngine } from "./feed-forward-engine";
import { type ForwardContext, NormalisationType } from "./type";

/** Encoder of one active input group: the inputs it reads and its MLP, whose output size is the vector size. */
export interface GroupEncoder extends NnTrainingDeps {
	inputs: readonly number[];
}

export interface EncoderContext {
	encoders: ForwardContext[];
	head: ForwardContext;
	output: Float32Array;
}

/**
 * One encoder per active input group, their vectors concatenated into the asset
 * token, then the DQN head of the asset (ADR-0076 §1). The inputs from
 * `marketSize` on (agent state) go to the head as they are; an input no encoder
 * reads is ignored. A network per asset shares the encoders' layers and owns its
 * head; `getWeights` / `setWeights` read and write each part's `layers` apart.
 */
export class EncoderNetwork {
	private readonly _parts: {
		forward: FeedForwardEngine;
		backprop: BackpropEngine;
	}[];

	constructor(
		private readonly _marketSize: number,
		private readonly _encoders: readonly GroupEncoder[],
		head: NnTrainingDeps
	) {
		// The head's input gradient would skip its normalisation.
		if (head.config.normalisationType !== NormalisationType.None) {
			throw agentError("The head of an encoder network takes no normalisation");
		}
		this._parts = [..._encoders, head].map((part) => ({
			forward: new FeedForwardEngine(part.config, part.layers),
			backprop: new BackpropEngine(part),
		}));
	}

	/** `reuse`: a context of this network the caller no longer reads; its arrays are overwritten. */
	forward(input: Float32Array, reuse?: EncoderContext): EncoderContext {
		const encoders = this._encoders.map((encoder, index) => {
			const { inputs } = encoder;
			const own =
				reuse?.encoders[index].input ?? new Float32Array(inputs.length);
			for (let i = 0; i < inputs.length; i++) {
				own[i] = input[inputs[i]];
			}
			return this._parts[index].forward.forward(own, reuse?.encoders[index]);
		});
		const state = input.subarray(this._marketSize);
		const headInput =
			reuse?.head.input ??
			new Float32Array(
				encoders.reduce((sum, context) => sum + context.output.length, 0) +
					state.length
			);
		let offset = 0;
		for (const context of encoders) {
			headInput.set(context.output, offset);
			offset += context.output.length;
		}
		headInput.set(state, offset);
		const head = this._parts[encoders.length].forward.forward(
			headInput,
			reuse?.head
		);
		return { encoders, head, output: head.output };
	}

	/** One SGD step of the head and every encoder towards `target`. */
	trainFrom(context: EncoderContext, target: Float32Array): void {
		const tokenGrad = new Float32Array(context.head.input.length);
		this._parts[context.encoders.length].backprop.backprop(
			context.head,
			target,
			tokenGrad
		);
		let offset = 0;
		context.encoders.forEach((encoder, index) => {
			const end = offset + encoder.output.length;
			this._parts[index].backprop.backpropFrom(
				encoder,
				tokenGrad.subarray(offset, end)
			);
			offset = end;
		});
	}
}
