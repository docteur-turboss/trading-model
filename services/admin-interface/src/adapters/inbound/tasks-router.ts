import { type Request, type Response, Router } from "express";
import type { createGithubTasks } from "../outbound/github-tasks";

/** `GET /api/tasks`: what waits for the owner. 502 when GitHub is down and nothing is cached. */
export function createTasksRouter(
	tasks: ReturnType<typeof createGithubTasks>
): Router {
	const router = Router();
	router.get("/api/tasks", async (_req: Request, res: Response) => {
		try {
			res.json(await tasks.get());
		} catch {
			res.status(502).json({ error: "GitHub unreachable" });
		}
	});
	return router;
}
