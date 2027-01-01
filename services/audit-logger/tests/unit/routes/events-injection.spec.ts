import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { serveEvents } from "../../helpers/http";

/**
 * Public routes (gateway PUBLIC_ROUTES): an object (`[$ne]`, JSON) in a query
 * or path parameter must be refused or reach the repository as a literal
 * string (issue #648): mysql2 expands an object bound to `?`.
 */
const PARAMS = [
	"topic",
	"publisher",
	"correlationId",
	"actor",
	"startDate",
	"endDate",
	"before",
	"limit",
];
const OPERATORS = [
	(p: string) => `${p}[$ne]=x`,
	(p: string) => `${p}[$gt]=`,
	(p: string) => `${p}[$where]=1`,
	(p: string) => `${p}[$regex]=.*`,
	(p: string) => `${p}=${encodeURIComponent('{"$ne":null}')}`,
];

describe("audit-logger public routes: operator injection", () => {
	const { repo: auditRepo, request } = serveEvents();

	beforeEach(() => {
		jest.clearAllMocks();
		auditRepo.query.mockResolvedValue({
			docs: [],
			total: 0,
			nextCursor: null,
			limit: 10,
		});
		auditRepo.findById.mockResolvedValue(null);
	});

	it.each(PARAMS.flatMap((p) => OPERATORS.map((op) => op(p))))(
		"GET /events?%s never gives the repository an operator object",
		async (qs) => {
			const res = await request(`/events?${qs}`);
			expect(res.status).not.toBe(500);
			for (const [filter] of auditRepo.query.mock.calls) {
				for (const key of ["topic", "publisher", "correlationId", "actor"]) {
					expect(["string", "undefined"]).toContain(
						typeof (filter as any)[key]
					);
				}
			}
		}
	);

	it("GET /events/:messageId with an operator is a 400/404, never a document", async () => {
		const res = await request(`/events/${encodeURIComponent('{"$ne":null}')}`);
		expect([400, 404]).toContain(res.status);
		for (const [id] of auditRepo.findById.mock.calls) {
			expect(typeof id).toBe("string");
		}
	});
});
