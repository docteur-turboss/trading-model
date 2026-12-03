import { agentError } from "@trading-model/model-runtime/errors";
import type {
	ForwardContext,
	QLearningExperience,
} from "@trading-model/model-runtime/neural-network/type";
import type { NeuralNetwork } from "./neural-network";

function _assertActionInRange(action: number, actionCount: number): void {
	if (!Number.isInteger(action) || action < 0 || action >= actionCount) {
		throw agentError(
			`Q-learning action ${action} is outside [0, ${actionCount - 1}].`
		);
	}
}

/**
 * Replay target of a stored transition: the network's current Q-values, the
 * played action moved towards `reward + discount · max Q(next)` by `weight`
 * of the TD error (the importance-sampling weight of prioritized replay; 1
 * otherwise). The values stored with the transition are stale by then.
 * `context` is the forward pass of `exp.input`, to train on `target` before the
 * next call: its buffers are then overwritten.
 */
export function computeReplayTarget(
	nn: NeuralNetwork,
	exp: QLearningExperience,
	discount: number,
	weight = 1
): { target: Float32Array; tdError: number; context: ForwardContext } {
	const context = nn.forward(exp.input, 0);
	const target = context.output.slice();
	_assertActionInRange(exp.action, target.length);
	const maxNextQ = exp.done
		? 0
		: Math.max(...nn.forward(exp.nextState, 1).output);
	const tdError =
		exp.reward + (exp.discount ?? discount) * maxNextQ - target[exp.action];
	target[exp.action] += weight * tdError;
	return { target, tdError, context };
}
