import type { Request, RequestHandler, Response } from "express";
import { register } from "prom-client";

export const metricsHandler: RequestHandler = (
	_req: Request,
	res: Response
): void => {
	res.set("Content-Type", register.contentType);
	register
		.metrics()
		.then((data) => res.send(data))
		.catch((err) => {
			res.status(500).send(err instanceof Error ? err.message : String(err));
		});
};
