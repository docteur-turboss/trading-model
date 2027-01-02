import { type Request, type Response, Router } from "express";
import { FONT_FILES, FONT_LICENSE } from "./fonts";
import {
	HOME_JS,
	PAGE_CSS,
	PAGE_HTML,
	PAGE_JS,
	PROBLEM_JS,
	PROBLEM_PATH,
	SECTIONS,
	TASKS_JS,
} from "./page";

/** Static files of the page, served from the same origin as the service API (ADR-0100). */
export const STATIC_FILES: Record<
	string,
	{ type: string; body: string | Buffer }
> = {
	...Object.fromEntries(
		SECTIONS.map((section) => [
			section.path,
			{ type: "text/html; charset=utf-8", body: PAGE_HTML },
		])
	),
	[PROBLEM_PATH]: { type: "text/html; charset=utf-8", body: PAGE_HTML },
	"/probleme.js": {
		type: "text/javascript; charset=utf-8",
		body: PROBLEM_JS,
	},
	...Object.fromEntries(
		Object.entries(FONT_FILES).map(([path, body]) => [
			path,
			{ type: "font/woff2", body },
		])
	),
	"/fonts/LICENSE.txt": {
		type: "text/plain; charset=utf-8",
		body: FONT_LICENSE,
	},
	"/app.css": { type: "text/css; charset=utf-8", body: PAGE_CSS },
	"/app.js": { type: "text/javascript; charset=utf-8", body: PAGE_JS },
	"/taches.js": { type: "text/javascript; charset=utf-8", body: TASKS_JS },
	"/home.js": { type: "text/javascript; charset=utf-8", body: HOME_JS },
};

/** No external origin, no inline script or style: fonts, scripts and styles come from this service only. */
export const CONTENT_SECURITY_POLICY =
	"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** `GET` of the page and its static files; any other path falls through to a 404. */
export function createStaticRouter(): Router {
	const router = Router();
	router.get("/{*path}", (req: Request, res: Response, next) => {
		const file = STATIC_FILES[req.path];
		if (!file) {
			next();
			return;
		}
		res
			.type(file.type)
			.set("Content-Security-Policy", CONTENT_SECURITY_POLICY)
			.send(file.body);
	});
	return router;
}
