import { type Request, type Response, Router } from "express";
import {
	AnswerError,
	type createGithubAnswer,
} from "../outbound/github-answer";
import type { createGithubTasks } from "../outbound/github-tasks";

/** `GET /api/tasks`: what waits for the owner. 502 when GitHub is down and nothing is cached. */
export function createTasksRouter(
	tasks: ReturnType<typeof createGithubTasks>,
	answer: ReturnType<typeof createGithubAnswer>
): Router {
	const router = Router();
	router.get("/api/tasks", async (_req: Request, res: Response) => {
		try {
			res.json(await tasks.get());
		} catch {
			res.status(502).json({ error: "GitHub unreachable" });
		}
	});
	/** `POST /api/tasks/:number/answer` `{ id, text }`: the text is published as is, once per `id`. */
	router.post("/api/tasks/:number/answer", async (req, res) => {
		const { id, text } = req.body ?? {};
		const number = Number(req.params.number);
		if (
			!Number.isInteger(number) ||
			typeof id !== "string" ||
			!id ||
			typeof text !== "string" ||
			!text.trim()
		) {
			res.status(400).json({ error: "number, id and text are required" });
			return;
		}
		try {
			res.status(201).json({ url: await answer.post(number, id, text) });
		} catch (err) {
			const status = err instanceof AnswerError ? err.status : 502;
			res.status(status).json({ error: (err as Error).message });
		}
	});
	return router;
}
