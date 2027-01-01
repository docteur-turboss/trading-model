import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
	GenericContainer,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import { createRedisClient } from "../../src/redis-connection-manager";
import { redisConnectionFromEnv } from "../../src/redis-env";
import { composeImage } from "./support";

// The start script of the K8s Redis (deploy/k8s/infra/redis.sh): TLS only
// (issue #930) and one ACL user per service (ADR-0047).
const SCRIPT = join(__dirname, "../../../../deploy/k8s/infra/redis.sh");
const dir = mkdtempSync(join(tmpdir(), "redis-spec-"));
const openssl = (...args: string[]) =>
	execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
// ACL passwords, as Secret trading-model-secrets gives them to the pod.
const PASSWORDS = {
	internal: "internal-pw",
	"admin-interface": "admin-pw",
	"audit-logger": "audit-pw",
	"trader-trainer": "trainer-pw",
	"model-evaluator": "evaluator-pw",
	"risk-execution": "risk-pw",
	"decision-consumer": "decision-pw",
	exporter: "exporter-pw",
};
type User = keyof typeof PASSWORDS | "operator";
const journal = (topic: string) =>
	`trading-model:message-manager:journal:${topic}`;

function makeCertificates(): void {
	openssl(
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		"ca.key",
		"-out",
		"ca.crt",
		"-subj",
		"/CN=spec-ca",
		"-days",
		"1"
	);
	openssl(
		"req",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		"tls.key",
		"-out",
		"tls.csr",
		"-subj",
		"/CN=redis"
	);
	writeFileSync(
		join(dir, "san.cnf"),
		"subjectAltName=DNS:redis,IP:127.0.0.1\n"
	);
	openssl(
		"x509",
		"-req",
		"-in",
		"tls.csr",
		"-CA",
		"ca.crt",
		"-CAkey",
		"ca.key",
		"-CAcreateserial",
		"-out",
		"tls.crt",
		"-days",
		"1",
		"-extfile",
		"san.cnf"
	);
}

describe("K8s Redis start script (redis.sh)", () => {
	let redis: StartedTestContainer;

	/** First reply line of a space-separated redis-cli command run as `user` in the pod. */
	const reply = async (user: User | undefined, command: string) => {
		const password =
			PASSWORDS[user === "operator" ? "internal" : (user ?? "internal")];
		const { output } = await redis.exec([
			"env",
			`REDISCLI_AUTH=${user ? password : ""}`,
			"redis-cli",
			"--tls",
			"--cacert",
			"/etc/redis-tls/ca.crt",
			"--sni",
			"redis",
			"-p",
			"6380",
			"--raw",
			...(user ? ["--user", user] : []),
			...command.split(" "),
		]);
		return output.trim().split("\n")[0];
	};
	const connect = (servername?: string) => {
		const connection = redisConnectionFromEnv({
			REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6380)}`,
			REDIS_USERNAME: "audit-logger",
			REDIS_PASSWORD: PASSWORDS["audit-logger"],
			REDIS_TLS_MODE: "required",
			REDIS_TLS_CA: join(dir, "ca.crt"),
			REDIS_TLS_SERVERNAME: servername,
		});
		if (!connection) {
			throw new Error("no connection");
		}
		return createRedisClient(connection, {
			maxRetriesPerRequest: 0,
			retryStrategy: () => null,
		});
	};

	beforeAll(async () => {
		makeCertificates();
		redis = await new GenericContainer(composeImage("redis"))
			.withResourcesQuota({ memory: 0.25 })
			.withEnvironment(
				Object.fromEntries(
					Object.entries(PASSWORDS).map(([user, password]) => [
						`REDIS_${user.toUpperCase().replace("-", "_")}_PASSWORD`,
						password,
					])
				)
			)
			.withCopyFilesToContainer([
				{ source: SCRIPT, target: "/scripts/redis.sh" },
				...["tls.crt", "tls.key", "ca.crt"].map((f) => ({
					source: join(dir, f),
					target: `/etc/redis-tls/${f}`,
					mode: 0o644,
				})),
			])
			.withCommand(["sh", "/scripts/redis.sh", "server", "--appendonly", "no"])
			.withExposedPorts(6380)
			.withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
			.withStartupTimeout(120_000)
			.start();
	}, 120_000);

	afterAll(async () => {
		await redis?.stop();
	});

	it("should serve the client factory in TLS only, verifying the server name", async () => {
		const secure = connect();
		await expect(secure.ping()).resolves.toBe("PONG");
		secure.disconnect();
		const wrong = connect("other-host");
		await expect(wrong.ping()).rejects.toThrow();
		wrong.disconnect();
		const { output } = await redis.exec(["redis-cli", "-p", "6379", "PING"]);
		expect(output).not.toContain("PONG");
	});

	it("should pass the probe", async () => {
		const run = await redis.exec(["sh", "/scripts/redis.sh", "probe"]);
		expect(run.exitCode).toBe(0);
	});

	it("should exit non-zero naming the variable when the internal password is empty", async () => {
		const run = await redis.exec([
			"env",
			"REDIS_INTERNAL_PASSWORD=",
			"sh",
			"/scripts/redis.sh",
			"server",
		]);
		expect(run.exitCode).toBe(64);
		expect(run.output).toContain("REDIS_INTERNAL_PASSWORD");
	});

	it("should keep each service on its own key prefix and commands", async () => {
		const own = journal("dlq.entry.added");
		const bus = journal("");
		const denied = /^NOPERM/;
		// Anything but a refusal.
		const allowed = /^(?!NOPERM)/;
		const added = /^\d+-\d+$/;
		const checks: [User, string, RegExp][] = [
			["audit-logger", `XADD ${own} * f 1`, added],
			["audit-logger", "XADD other:key * f 1", denied],
			["audit-logger", "FLUSHALL", denied],
			["audit-logger", `GET ${own}`, denied],
			// The journal backlog gauges (issue #606): XINFO / XPENDING / XRANGE on its own prefix only.
			["audit-logger", `XGROUP CREATE ${own} g 0`, /^OK$/],
			["audit-logger", `XINFO GROUPS ${own}`, allowed],
			// The operator removes a retired group and its registration, nothing else.
			["operator", `XGROUP DESTROY ${own} g`, /^1$/],
			["operator", `SREM ${bus.slice(0, -1)}-groups x`, /^\d+$/],
			["operator", `GET ${own}`, denied],
			["audit-logger", `XGROUP CREATE ${own} g 0`, /^OK$/],
			["audit-logger", `XPENDING ${own} g`, allowed],
			["audit-logger", `XRANGE ${own} - + COUNT 1`, allowed],
			// Dead stream length (XLEN) of a subscribed topic.
			[
				"audit-logger",
				"XLEN trading-model:message-manager:dead:dlq.entry.added",
				allowed,
			],
			["audit-logger", "XINFO GROUPS other:stream", denied],
			// Bus users (#1620): the trainer writes its own topics only and acknowledges no other group.
			["trader-trainer", `XADD ${bus}training.model.published * m 1`, added],
			["trader-trainer", `XADD ${bus}market.trade.recent.fetch * m 1`, denied],
			[
				"trader-trainer",
				`XACK ${bus}training.model.published model-evaluator 0-1`,
				denied,
			],
			// The evaluator acknowledges the topic it subscribes to.
			[
				"model-evaluator",
				`XACK ${bus}training.model.published model-evaluator 0-1`,
				/^0$/,
			],
			["admin-interface", `XADD ${bus}admin.action.recorded * m 1`, added],
			["admin-interface", `XADD ${bus}risk.order.transitioned * m 1`, denied],
			// Risk publishers (#2676): order events for risk-execution, promotion for decision-consumer, nothing else.
			["risk-execution", `XADD ${bus}risk.order.transitioned * m 1`, added],
			["risk-execution", `XADD ${bus}decision.promotion.loaded * m 1`, denied],
			[
				"decision-consumer",
				`XADD ${bus}decision.promotion.loaded * m 1`,
				added,
			],
			["decision-consumer", `XADD ${bus}risk.order.transitioned * m 1`, denied],
			// High-water mark of the allocator (ADR-0076 §8): its own prefix only, through MGET and a script.
			[
				"decision-consumer",
				"EVAL return(redis.call('SET',KEYS[1],'1')) 1 trading-model:decision-consumer:hwm:v1",
				/^OK$/,
			],
			[
				"decision-consumer",
				"MGET trading-model:decision-consumer:hwm:v1",
				/^1$/,
			],
			[
				"decision-consumer",
				`EVAL return(redis.call('SET',KEYS[1],'1')) 1 ${own}`,
				denied,
			],
			[
				"audit-logger",
				`XGROUP DESTROY ${bus}training.model.published model-evaluator`,
				denied,
			],
			[
				"audit-logger",
				`XGROUP CREATE ${bus}training.model.published audit-logger 0 MKSTREAM`,
				/^OK$/,
			],
			// The redis_exporter sidecar (ADR-0056): metrics only.
			["exporter", "INFO server", /^# Server/],
			["exporter", "SLOWLOG LEN", /^\d+$/],
			["exporter", `GET ${own}`, denied],
			["exporter", "CONFIG GET requirepass", denied],
		];
		for (const [user, command, expected] of checks) {
			// The command is in the compared object so a failure names it.
			expect({ command, reply: await reply(user, command) }).toEqual({
				command,
				reply: expect.stringMatching(expected),
			});
		}
		// The default user is off.
		expect(await reply(undefined, "PING")).toMatch(/NOAUTH|WRONGPASS/);
	});
});
