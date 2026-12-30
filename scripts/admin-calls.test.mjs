import assert from "node:assert/strict";
import { test } from "node:test";
import { unknownAdminCalls } from "./lib/admin-calls.mjs";

const publicRoutes = new Set(["GET /v1/trader-trainer/best-agent"]);

test("call to a listed route: accepted", () => {
	assert.deepEqual(unknownAdminCalls({ "a.ts": 'call("GET /v1/trader-trainer/best-agent")' }, publicRoutes), []);
});

test("call to a missing route: refused", () => {
	assert.deepEqual(unknownAdminCalls({ "a.ts": 'call("GET /v1/trader-trainer/nope")' }, publicRoutes), ['a.ts: calls "GET /v1/trader-trainer/nope", which is not in PUBLIC_ROUTES']);
});
