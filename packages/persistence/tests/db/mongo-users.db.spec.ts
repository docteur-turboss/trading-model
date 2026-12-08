import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { MongoClient } from "mongodb";
import {
	GenericContainer,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import { composeImage } from "./support";

// deploy/mongo/users.js (ADR-0067) run against a mongod with authentication
// on, as the compose service `mongo-users` and the K8s Jobs run it.
const USERS_SCRIPT = join(__dirname, "../../../../deploy/mongo/users.js");
const PASSWORDS = {
	root: "root-pw",
	exporter: "exporter-pw",
	backup: "backup-pw",
	"audit-logger": "audit-pw",
};
const SCRIPT_ENV = [
	"MONGO_ROOT_PASSWORD=root-pw",
	"MONGO_EXPORTER_PASSWORD=exporter-pw",
	"MONGO_BACKUP_PASSWORD=backup-pw",
	"MONGO_AUDIT_PASSWORD=audit-pw",
	"MONGO_AUDIT_DB=audit",
];

let container: StartedTestContainer;
let host: string;

async function runUsersScript(): Promise<void> {
	const result = await container.exec([
		"env",
		...SCRIPT_ENV,
		"mongosh",
		"--quiet",
		"admin",
		"--file",
		"/scripts/users.js",
	]);
	expect({ code: result.exitCode, out: result.output }).toMatchObject({
		code: 0,
	});
}

async function client(user: keyof typeof PASSWORDS): Promise<MongoClient> {
	return new MongoClient(`mongodb://${host}/?authSource=admin`, {
		auth: { username: user, password: PASSWORDS[user] },
		directConnection: true,
	}).connect();
}

/** Runs `action` as `user` and returns the MongoDB error code, or 0. */
async function codeOf(
	user: keyof typeof PASSWORDS,
	action: (c: MongoClient) => Promise<unknown>
): Promise<number> {
	const c = await client(user);
	try {
		await action(c);
		return 0;
	} catch (error) {
		return (error as { code?: number }).code ?? -1;
	} finally {
		await c.close();
	}
}

const UNAUTHORIZED = 13;
const events = (c: MongoClient) => c.db("audit").collection("audit_events");

describe("MongoDB users (deploy/mongo/users.js)", () => {
	beforeAll(async () => {
		container = await new GenericContainer(composeImage("mongo"))
			.withCommand(["mongod", "--auth"])
			.withEnvironment({
				MONGO_INITDB_ROOT_USERNAME: "root",
				MONGO_INITDB_ROOT_PASSWORD: PASSWORDS.root,
			})
			.withCopyFilesToContainer([
				{ source: USERS_SCRIPT, target: "/scripts/users.js" },
			])
			.withExposedPorts(27017)
			.withWaitStrategy(Wait.forLogMessage(/Waiting for connections/, 2))
			.start();
		host = `${container.getHost()}:${container.getMappedPort(27017)}`;
		await runUsersScript();
	}, 120_000);

	afterAll(async () => {
		await container?.stop();
	});

	it("refuses a client without credentials", async () => {
		const anonymous = await new MongoClient(`mongodb://${host}`, {
			directConnection: true,
		}).connect();
		await expect(events(anonymous).findOne({})).rejects.toMatchObject({
			code: UNAUTHORIZED,
		});
		await anonymous.close();
	});

	const write = (c: MongoClient) => events(c).insertOne({ a: 1 });
	const read = (c: MongoClient) => events(c).findOne({});
	const other = (c: MongoClient) => c.db("other").collection("x").findOne({});
	const monitor = (c: MongoClient) =>
		c.db("admin").command({ serverStatus: 1 });
	// audit-logger: its database only; exporter: monitoring, no data; backup: reads all, writes none.
	it.each([
		["audit-logger", write, 0],
		["audit-logger", other, UNAUTHORIZED],
		["exporter", monitor, 0],
		["exporter", read, UNAUTHORIZED],
		["backup", read, 0],
		["backup", write, UNAUTHORIZED],
	] as const)("gives %s, action %p, code %p", async (user, action, code) => {
		expect(await codeOf(user, action)).toBe(code);
	});

	it("applies a rotated password when it runs again", async () => {
		await runUsersScript();
		expect(
			await codeOf("audit-logger", (c) => c.db("audit").command({ ping: 1 }))
		).toBe(0);
	});
});
