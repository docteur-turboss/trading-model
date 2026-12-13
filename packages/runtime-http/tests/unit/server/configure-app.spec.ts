import { configureApp, createHealthApp } from "../../../src/configure-app";
import { get } from "./support/get";

describe("configureApp", () => {
	it("answers /ping, 404s unknown routes and trusts no proxy", async () => {
		const app = configureApp();

		const ping = await get(app, "/ping");

		expect(ping.status).toBe(200);
		expect(JSON.parse(ping.body)).toEqual({ status: "ok" });
		expect((await get(app, "/unknown")).status).toBe(404);
		expect(app.get("trust proxy")).toBeFalsy();
	});

	it("should not rate limit: 1001 requests on one route get no 429", async () => {
		const app = configureApp();
		const statuses = new Set<number>();
		for (let i = 0; i < 1001; i++) {
			statuses.add((await get(app, "/ping")).status);
		}

		expect([...statuses]).toEqual([200]);
	}, 60000);
});

describe("createHealthApp", () => {
	it.each([
		["/ping", 200],
		["/health/ready", 200],
		["/metrics", 404],
	])("answers %s with %i", async (path, status) => {
		const app = createHealthApp([{ name: "svid", check: () => true }]);

		expect((await get(app, path)).status).toBe(status);
	});
});
