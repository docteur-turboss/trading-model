import { randomUUID } from "node:crypto";
import {
	DlqEvent,
	type DlqEventMap,
} from "@trading-model/contracts/dlq-events";
import { normalizeError } from "@trading-model/contracts/errors";
import { runCli } from "@trading-model/runtime-http/run-cli";
import { openDlqCli } from "../config/dlq-cli";
import { OPERATOR, OPERATOR_REFUSED } from "./operator";

const USAGE = `Dead letters of the bus (ADR-0073), run inside an audit-logger pod:
  node services/audit-logger/dist/application/dlq-cli.js <operator> list <topic> [after]
      Prints 100 entries at most, oldest first; <after> is the id of the last entry of
      the previous page (excluded), to read the next one.
  node services/audit-logger/dist/application/dlq-cli.js <operator> replay <topic> <id>...
      Gives each entry back to the one group that failed, then removes it.
  node services/audit-logger/dist/application/dlq-cli.js <operator> delete <topic> <id>...
<operator> is recorded as the actor of the dlq.* audit event: a pseudonym
(op-01) matching [A-Za-z0-9_-]{1,64}.`;

export interface DlqCliDeps {
	streams: {
		list(topic: string, after?: string): Promise<unknown[]>;
		replay(topic: string, id: string): Promise<boolean>;
		delete(topic: string, id: string): Promise<boolean>;
	};
	/** Publishes the audit event; rejects when the bus refuses it. */
	publish<TEvent extends DlqEvent>(
		event: TEvent,
		payload: DlqEventMap[TEvent]
	): Promise<void>;
	out(text: string): void;
	err(text: string): void;
}

/** Runs a dlq-cli command; resolves to the process exit code. */
export async function runDlqCli(
	args: string[],
	deps: DlqCliDeps
): Promise<number> {
	const [actor, command, topic, ...ids] = args;
	const valid =
		actor &&
		topic &&
		((command === "list" && ids.length <= 1) ||
			((command === "replay" || command === "delete") && ids.length > 0));
	if (!valid) {
		deps.err(USAGE);
		return 2;
	}
	if (!OPERATOR.test(actor)) {
		deps.err(OPERATOR_REFUSED);
		return 2;
	}
	if (command === "list") {
		deps.out(JSON.stringify(await deps.streams.list(topic, ids[0]), null, 2));
		return 0;
	}
	// Published first: no entry is deleted or replayed without its audit event.
	const batchId = randomUUID();
	if (command === "replay") {
		// The ids asked for, with nothing replayed or failed yet.
		await deps.publish(DlqEvent.ReplayCompleted, {
			batchId,
			topic,
			ids,
			replayed: 0,
			failed: 0,
			actor,
		});
	} else if (command === "delete") {
		await deps.publish(DlqEvent.EntriesDeleted, {
			topic,
			ids,
			deleted: ids.length,
			actor,
		});
	}
	const done: string[] = [];
	const errors: unknown[] = [];
	try {
		for (const id of ids) {
			if (await deps.streams[command](topic, id)) {
				done.push(id);
			}
		}
	} catch (error) {
		errors.push(error);
	}
	if (command === "delete" && errors.length > 0) {
		deps.err(
			`not deleted: ${ids.filter((id) => !done.includes(id)).join(" ")}`
		);
	}
	const partialDelete = command === "delete" && done.length < ids.length;
	if (command === "replay" || partialDelete) {
		try {
			await (command === "replay"
				? deps.publish(DlqEvent.ReplayCompleted, {
						batchId,
						topic,
						ids: done,
						replayed: done.length,
						failed: ids.length - done.length,
						actor,
					})
				: deps.publish(DlqEvent.EntriesDeleted, {
						topic,
						ids: done,
						deleted: done.length,
						actor,
					}));
		} catch (publishError) {
			deps.err(
				`audit event not published: ${normalizeError(publishError).message}`
			);
			errors.push(publishError);
		}
	}
	if (errors.length > 0) {
		throw errors[0];
	}
	const failed = ids.length - done.length;
	deps.out(`${command}: ${done.length} done, ${failed} not found`);
	return failed > 0 ? 1 : 0;
}

if (require.main === module) {
	const cli = openDlqCli();
	runCli(() =>
		runDlqCli(process.argv.slice(2), {
			...cli,
			out: (text) => console.log(text),
			err: (text) => console.error(text),
		})
	);
}
