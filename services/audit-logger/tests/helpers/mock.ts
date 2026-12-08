import { jest } from "@jest/globals";

export const fn = () => jest.fn<(...args: any[]) => any>();

/** A MongoDB find cursor over `docs`. */
export const cursorOf = (docs: unknown[] = []) => ({
	sort: fn().mockReturnThis(),
	skip: fn().mockReturnThis(),
	limit: fn().mockReturnThis(),
	batchSize: fn().mockReturnThis(),
	toArray: fn().mockResolvedValue(docs),
});
