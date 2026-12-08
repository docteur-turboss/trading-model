import type { NextFunction, Request, Response } from "express";
import type { ResponseObject } from "./response-exception";

/**
 * Wraps an Express handler: a returned {@link ResponseObject} is sent as the
 * response, a thrown error or rejection goes to `next()`.
 */
export const catchSync =
	(
		errorFunction: (
			req: Request,
			res: Response,
			next: NextFunction
		) => undefined | ResponseObject | Promise<ResponseObject | undefined>
	) =>
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const result = await errorFunction(req, res, next);
			if (result && typeof result === "object" && "status" in result) {
				const response = result as ResponseObject;
				res
					.status(response.status)
					.set(response.headers ?? {})
					.type(response.contentType ?? "json")
					.send(response.data);
			}
		} catch (err) {
			next(err);
		}
	};
