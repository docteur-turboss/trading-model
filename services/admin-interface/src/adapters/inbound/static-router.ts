import { type Request, type Response, Router } from "express";

/** Static files of the page, served from the same origin as the service API (ADR-0100). */
const FILES: Record<string, { type: string; body: string }> = {
	"/": {
		type: "text/html; charset=utf-8",
		body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Admin</title><link rel="stylesheet" href="/app.css"></head><body></body></html>',
	},
	"/app.css": { type: "text/css; charset=utf-8", body: "body{margin:0}" },
};

/** `GET` of the page and its static files; any other path falls through to a 404. */
export function createStaticRouter(): Router {
	const router = Router();
	router.get("/{*path}", (req: Request, res: Response, next) => {
		const file = FILES[req.path];
		if (!file) {
			next();
			return;
		}
		res.type(file.type).send(file.body);
	});
	return router;
}
