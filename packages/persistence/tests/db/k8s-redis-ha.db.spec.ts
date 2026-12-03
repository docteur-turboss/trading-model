import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import type Redis from "ioredis";
import {
	GenericContainer,
	Network,
	type StartedNetwork,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import type { RedisConnectionConfig } from "../../src/redis-config";
import { createRedisClient } from "../../src/redis-connection-manager";
import { redisConnectionFromEnv } from "../../src/redis-env";

const { composeImage } = require("../../../../scripts/compose-image.cjs") as {
	composeImage: (service: string) => string;
};

// The start script of the K8s Redis HA StatefulSets, run here on a Docker
// network where each container plays a pod: same hostnames, same DNS names.
const HA_SCRIPT = join(__dirname, "../../../../deploy/k8s/infra/redis-ha.sh");
const ORDINALS = [0, 1, 2];
const REDIS_PORT = 6379;
const SENTINEL_PORT = 26379;
const FAILOVER_DEADLINE_MS = 20_000;
// ACL passwords, as the redis-credentials Secret gives them to the pods.
const PASSWORDS = {
	internal: "internal-pw",
	"audit-logger": "audit-pw",
	"trader-trainer": "trainer-pw",
	"model-evaluator": "evaluator-pw",
	"risk-execution": "risk-pw",
	"decision-consumer": "decision-pw",
	exporter: "exporter-pw",
};
// Journal streams of topics audit-logger both publishes and subscribes: the only generic write its ACL allows.
const journal = (topic: string) =>
	`trading-model:message-manager:journal:${topic}`;
const HA_ENV = {
	REDIS_INTERNAL_PASSWORD: PASSWORDS.internal,
	REDIS_AUDIT_LOGGER_PASSWORD: PASSWORDS["audit-logger"],
	REDIS_TRADER_TRAINER_PASSWORD: PASSWORDS["trader-trainer"],
	REDIS_MODEL_EVALUATOR_PASSWORD: PASSWORDS["model-evaluator"],
	REDIS_RISK_EXECUTION_PASSWORD: PASSWORDS["risk-execution"],
	REDIS_DECISION_CONSUMER_PASSWORD: PASSWORDS["decision-consumer"],
	REDIS_EXPORTER_PASSWORD: PASSWORDS.exporter,
	REDIS_HOSTS: ORDINALS.map((n) => `redis-${n}`).join(" "),
	SENTINEL_HOSTS: ORDINALS.map((n) => `redis-sentinel-${n}`).join(" "),
	DOWN_AFTER_MS: "1000",
	FAILOVER_TIMEOUT_MS: "5000",
	SENTINEL_CONF: "/tmp/sentinel.conf",
};

function startPod(
	network: StartedNetwork,
	name: string,
	role: "server" | "sentinel",
	port: number,
	readyLog: string
): Promise<StartedTestContainer> {
	const args = role === "server" ? ["--appendonly", "no"] : [];
	return new GenericContainer(composeImage("redis"))
		.withNetwork(network)
		.withHostname(name)
		.withNetworkAliases(name)
		.withExposedPorts(port)
		.withEnvironment(HA_ENV)
		.withCopyFilesToContainer([
			{ source: HA_SCRIPT, target: "/scripts/redis-ha.sh" },
		])
		.withCommand(["sh", "/scripts/redis-ha.sh", role, ...args])
		.withWaitStrategy(Wait.forLogMessage(readyLog))
		.withStartupTimeout(120_000)
		.start();
}

const startRedis = (network: StartedNetwork, n: number) =>
	startPod(
		network,
		`redis-${n}`,
		"server",
		REDIS_PORT,
		"Ready to accept connections"
	);
const startSentinel = (network: StartedNetwork, n: number) =>
	startPod(
		network,
		`redis-sentinel-${n}`,
		"sentinel",
		SENTINEL_PORT,
		"+monitor master"
	);

async function cliAs(
	node: StartedTestContainer,
	user: string | undefined,
	password: string,
	...args: string[]
): Promise<string[]> {
	const { output } = await node.exec([
		"env",
		`REDISCLI_AUTH=${password}`,
		"redis-cli",
		"--raw",
		...(user ? ["--user", user] : []),
		...args,
	]);
	return output.trim().split("\n");
}

// The internal `ha` user on the data nodes, the sentinel password on a sentinel.
const cli = (node: StartedTestContainer, ...args: string[]) =>
	cliAs(node, args[0] === "-p" ? undefined : "ha", PASSWORDS.internal, ...args);

const asService = (
	node: StartedTestContainer,
	service: keyof typeof PASSWORDS,
	...args: string[]
) => cliAs(node, service, PASSWORDS[service], ...args);

const role = async (node: StartedTestContainer) => (await cli(node, "ROLE"))[0];

async function sentinelField(
	sentinel: StartedTestContainer,
	field: string
): Promise<string> {
	const fields = await cli(
		sentinel,
		"-p",
		String(SENTINEL_PORT),
		"SENTINEL",
		"master",
		"mymaster"
	);
	return fields[fields.indexOf(field) + 1];
}

async function eventually(
	check: () => Promise<boolean>,
	timeoutMs = 60_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

/** Commands fail fast while Redis is unreachable (issue #1740): a write during a failover is retried. */
async function setDuringFailover(client: Redis, key: string): Promise<void> {
	await eventually(async () => {
		try {
			await client.xadd(key, "*", "f", "1");
			return true;
		} catch {
			return false;
		}
	}, FAILOVER_DEADLINE_MS);
}

// The scenario runs in order: each step starts from the previous one's topology.
describe("K8s Redis HA start script — real failovers", () => {
	let network: StartedNetwork;
	const redis: StartedTestContainer[] = [];
	const sentinels: StartedTestContainer[] = [];
	const extras: StartedTestContainer[] = [];
	// Sentinels hand out network addresses; the client reaches each node
	// through its mapped port instead.
	const natMap: Record<string, { host: string; port: number }> = {};
	let client: Redis;

	const ipOf = (node: StartedTestContainer) =>
		node.getIpAddress(network.getName());
	const mapNode = (node: StartedTestContainer) => {
		natMap[`${ipOf(node)}:${REDIS_PORT}`] = {
			host: node.getHost(),
			port: node.getMappedPort(REDIS_PORT),
		};
	};
	const masterIp = () => sentinelField(sentinels[0], "ip");
	const masterNode = async () => {
		const ip = await masterIp();
		return redis.find((node) => ipOf(node) === ip) as StartedTestContainer;
	};

	beforeAll(async () => {
		network = await new Network().start();
		// Both StatefulSets start together, as on a fresh cluster.
		const [nodes, watchers] = await Promise.all([
			Promise.all(ORDINALS.map((n) => startRedis(network, n))),
			Promise.all(ORDINALS.map((n) => startSentinel(network, n))),
		]);
		redis.push(...nodes);
		sentinels.push(...watchers);
		await eventually(async () => (await masterNode()) !== undefined);

		redis.forEach(mapNode);
		const connection = redisConnectionFromEnv({
			REDIS_SENTINELS: sentinels
				.map((s) => `localhost:${s.getMappedPort(SENTINEL_PORT)}`)
				.join(","),
			REDIS_USERNAME: "audit-logger",
			REDIS_PASSWORD: PASSWORDS["audit-logger"],
			REDIS_SENTINEL_PASSWORD: PASSWORDS.internal,
		}) as RedisConnectionConfig;
		client = createRedisClient(connection, { natMap });
		await client.connect();
	}, 240_000);

	afterAll(async () => {
		await Promise.all(
			[...sentinels, ...redis, ...extras].map((node) =>
				node.stop().catch(() => {})
			)
		);
		client?.disconnect();
		await network?.stop();
	}, 120_000);

	it("should bootstrap redis-0 as master, two replicas and three sentinels that know them all", async () => {
		expect(await masterIp()).toBe(ipOf(redis[0]));
		await eventually(async () => (await role(redis[1])) === "slave");
		await eventually(async () => (await role(redis[2])) === "slave");
		// Sentinels learn of replicas from the master's INFO, every 10s: until
		// then a failover finds no replica to promote.
		for (const sentinel of sentinels) {
			await eventually(
				async () =>
					(await sentinelField(sentinel, "num-other-sentinels")) === "2" &&
					(await sentinelField(sentinel, "num-slaves")) === "2"
			);
		}

		await client.xadd(journal("dlq.entry.added"), "*", "f", "1");
		await eventually(
			async () =>
				(
					await asService(
						redis[1],
						"audit-logger",
						"XLEN",
						journal("dlq.entry.added")
					)
				)[0] === "1"
		);
	});

	it("should keep each service on its own key prefix and commands", async () => {
		const master = await masterNode();
		const first = async (service: "audit-logger", ...args: string[]) =>
			(await asService(master, service, ...args))[0];
		const foreign = journal("dlq.entry.added");

		await expect(
			first("audit-logger", "XADD", journal("dlq.entry.added"), "*", "f", "1")
		).resolves.toMatch(/^\d+-\d+$/);
		await expect(
			first("audit-logger", "XADD", "other:key", "*", "f", "1")
		).resolves.toMatch(/^NOPERM/);
		await expect(first("audit-logger", "FLUSHALL")).resolves.toMatch(/^NOPERM/);
		await expect(first("audit-logger", "GET", foreign)).resolves.toMatch(
			/^NOPERM/
		);
		// The bus (ADR-0073): Redis Streams under the bus prefix.
		await expect(
			first(
				"audit-logger",
				"XADD",
				"trading-model:message-manager:journal:dlq.entry.added",
				"*",
				"m",
				"1"
			)
		).resolves.toMatch(/^\d+-\d+$/);
		// The journal backlog gauges (issue #606): XINFO / XPENDING / XRANGE on its own prefix only.
		const journalKey = "trading-model:message-manager:journal:dlq.entry.added";
		await first("audit-logger", "XGROUP", "CREATE", journalKey, "g", "0");
		await expect(
			first("audit-logger", "XINFO", "GROUPS", journalKey)
		).resolves.not.toMatch(/^NOPERM/);
		// The operator removes a retired group and its registration, nothing else.
		const operator = async (...args: string[]) =>
			(await cliAs(master, "operator", PASSWORDS.internal, ...args))[0];
		await expect(operator("XGROUP", "DESTROY", journalKey, "g")).resolves.toBe(
			"1"
		);
		await expect(
			operator("SREM", "trading-model:message-manager:journal-groups", "x")
		).resolves.toMatch(/^\d+$/);
		await expect(operator("GET", journalKey)).resolves.toMatch(/^NOPERM/);
		await first("audit-logger", "XGROUP", "CREATE", journalKey, "g", "0");
		await expect(
			first("audit-logger", "XPENDING", journalKey, "g")
		).resolves.not.toMatch(/^NOPERM/);
		await expect(
			first("audit-logger", "XRANGE", journalKey, "-", "+", "COUNT", "1")
		).resolves.not.toMatch(/^NOPERM/);
		// Dead stream length (XINFO STREAM) of a subscribed topic.
		await expect(
			first(
				"audit-logger",
				"XINFO",
				"STREAM",
				"trading-model:message-manager:dead:dlq.entry.added"
			)
		).resolves.not.toMatch(/^NOPERM/);
		await expect(
			first("audit-logger", "XINFO", "GROUPS", "other:stream")
		).resolves.toMatch(/^NOPERM/);
		// Bus users (#1620): the trainer writes its own topics only and acknowledges no other group.
		const bus = "trading-model:message-manager:journal:";
		const trainer = async (...args: string[]) =>
			(await asService(master, "trader-trainer", ...args))[0];
		await expect(
			trainer("XADD", `${bus}training.model.published`, "*", "m", "1")
		).resolves.toMatch(/^\d+-\d+$/);
		await expect(
			trainer("XADD", `${bus}market.trade.recent.fetch`, "*", "m", "1")
		).resolves.toMatch(/^NOPERM/);
		await expect(
			trainer(
				"XACK",
				`${bus}training.model.published`,
				"model-evaluator",
				"0-1"
			)
		).resolves.toMatch(/^NOPERM/);
		// The evaluator acknowledges the topic it subscribes to.
		await expect(
			asService(
				master,
				"model-evaluator",
				"XACK",
				`${bus}training.model.published`,
				"model-evaluator",
				"0-1"
			)
		).resolves.toEqual(["0"]);
		// Risk publishers (#2676): order events for risk-execution, promotion for decision-consumer, nothing else.
		for (const [service, own, other] of [
			["risk-execution", "risk.order.transitioned", "risk.promotion.loaded"],
			["decision-consumer", "risk.promotion.loaded", "risk.order.transitioned"],
		] as const) {
			await expect(
				asService(master, service, "XADD", `${bus}${own}`, "*", "m", "1")
			).resolves.toEqual([expect.stringMatching(/^\d+-\d+$/)]);
			await expect(
				asService(master, service, "XADD", `${bus}${other}`, "*", "m", "1")
			).resolves.toEqual([expect.stringMatching(/^NOPERM/)]);
		}
		await expect(
			(
				await asService(
					master,
					"audit-logger",
					"XGROUP",
					"DESTROY",
					`${bus}training.model.published`,
					"model-evaluator"
				)
			)[0]
		).toMatch(/^NOPERM/);
		await expect(
			(
				await asService(
					master,
					"audit-logger",
					"XGROUP",
					"CREATE",
					`${bus}training.model.published`,
					"audit-logger",
					"0",
					"MKSTREAM"
				)
			)[0]
		).toBe("OK");
		// The default user is off; the internal user reaches no key.
		expect((await cliAs(master, undefined, "", "PING"))[0]).toMatch(
			/NOAUTH|WRONGPASS/
		);
		expect((await cli(master, "GET", foreign))[0]).toMatch(/^NOPERM/);
		// Sentinels refuse a client without credentials too.
		expect(
			(
				await cliAs(
					sentinels[0],
					undefined,
					"",
					"-p",
					String(SENTINEL_PORT),
					"SENTINEL",
					"masters"
				)
			)[0]
		).toMatch(/NOAUTH|WRONGPASS/);
	});

	// The redis_exporter sidecars (ADR-0056): metrics only, on nodes and sentinels.
	it("should let the exporter user read metrics and nothing else", async () => {
		const master = await masterNode();
		const exporter = async (node: StartedTestContainer, ...args: string[]) =>
			(await cliAs(node, "exporter", PASSWORDS.exporter, ...args))[0];

		await expect(exporter(master, "INFO", "replication")).resolves.toMatch(
			/^# Replication/
		);
		await expect(exporter(master, "SLOWLOG", "LEN")).resolves.toMatch(/^\d+$/);
		await expect(
			exporter(master, "GET", journal("dlq.entry.added"))
		).resolves.toMatch(/^NOPERM/);
		// CONFIG GET would hand out masterauth, the internal password.
		await expect(
			exporter(master, "CONFIG", "GET", "masterauth")
		).resolves.toMatch(/^NOPERM/);
		await expect(exporter(master, "REPLICAOF", "NO", "ONE")).resolves.toMatch(
			/^NOPERM/
		);

		const port = String(SENTINEL_PORT);
		await expect(
			exporter(sentinels[0], "-p", port, "SENTINEL", "CKQUORUM", "mymaster")
		).resolves.toMatch(/^OK 3 usable Sentinels/);
		await expect(
			exporter(sentinels[0], "-p", port, "SENTINEL", "MASTERS")
		).resolves.toBe("name");
		await expect(
			exporter(sentinels[0], "-p", port, "SENTINEL", "FAILOVER", "mymaster")
		).resolves.toMatch(/^NOPERM/);
		await expect(
			exporter(
				sentinels[0],
				"-p",
				port,
				"SENTINEL",
				"SET",
				"mymaster",
				"quorum",
				"1"
			)
		).resolves.toMatch(/^NOPERM/);
	});

	it("should fail over when the master pod is deleted, then rejoin it as a replica", async () => {
		await redis[0].stop();

		const started = Date.now();
		await expect(
			setDuringFailover(client, journal("dlq.replay.completed"))
		).resolves.toBeUndefined();
		expect(Date.now() - started).toBeLessThan(FAILOVER_DEADLINE_MS);
		await expect(
			client.xlen(journal("dlq.entry.added"))
		).resolves.toBeGreaterThan(0);

		redis[0] = await startRedis(network, 0);
		mapNode(redis[0]);
		await eventually(async () => (await role(redis[0])) === "slave");
		await eventually(
			async () =>
				Number(
					(
						await asService(
							redis[0],
							"audit-logger",
							"XLEN",
							journal("dlq.replay.completed")
						)
					)[0]
				) >= 1
		);
	});

	// The planned failover of deploy-release.sh redis-last (ADR-0090): a write held on the old master is not lost.
	it("should let ha hold writes over a planned failover, the held write landing on the new master", async () => {
		const old = await masterNode();
		const key = journal("dlq.entry.added");
		await expect(
			cli(old, "CLIENT", "PAUSE", "30000", "WRITE")
		).resolves.toEqual(["OK"]);
		const held = setDuringFailover(client, key);
		await cli(
			sentinels[0],
			"-p",
			String(SENTINEL_PORT),
			"SENTINEL",
			"FAILOVER",
			"mymaster"
		);
		await eventually(async () => (await masterIp()) !== ipOf(old));
		await cli(old, "REPLICAOF", await masterIp(), String(REDIS_PORT));
		await expect(cli(old, "CLIENT", "UNPAUSE")).resolves.toEqual(["OK"]);

		await expect(held).resolves.toBeUndefined();
		const [len] = await asService(
			await masterNode(),
			"audit-logger",
			"XLEN",
			key
		);
		expect(Number(len)).toBeGreaterThanOrEqual(1);
		await eventually(async () => (await role(old)) === "slave");
	}, 120_000);

	it("should not keep a ghost of a recreated sentinel, and still fail over", async () => {
		const oldIp = ipOf(sentinels[1]);
		await sentinels[1].stop();
		// Takes the freed address, so the new pod comes back with another IP.
		extras.push(
			await new GenericContainer(composeImage("redis"))
				.withNetwork(network)
				.withCommand(["sleep", "300"])
				.start()
		);
		sentinels[1] = await startSentinel(network, 1);
		expect(ipOf(sentinels[1])).not.toBe(oldIp);
		await eventually(async () =>
			(
				await cli(
					sentinels[0],
					"-p",
					String(SENTINEL_PORT),
					"SENTINEL",
					"sentinels",
					"mymaster"
				)
			).includes(ipOf(sentinels[1]))
		);

		for (const sentinel of sentinels) {
			await expect(
				sentinelField(sentinel, "num-other-sentinels")
			).resolves.toBe("2");
		}

		const master = await masterNode();
		await master.stop();
		// No deadline here: under load a first attempt can still abort for
		// lack of fresh replica INFO, and Sentinel retries after 2x the timeout.
		await expect(
			setDuringFailover(client, journal("dlq.replay.completed"))
		).resolves.toBeUndefined();
		// The other sentinels learn of the switch from the one that failed over.
		await eventually(async () => (await masterIp()) !== ipOf(master));
	}, 120_000);
});

describe("K8s Redis HA start script — cold start", () => {
	let network: StartedNetwork;
	let pods: StartedTestContainer[] = [];

	afterAll(async () => {
		await Promise.all(pods.map((pod) => pod.stop().catch(() => {})));
		await network?.stop();
	}, 120_000);

	it("should promote the node that was master, not redis-0, after every pod restarts together", async () => {
		network = await new Network().start();
		// No sentinel: nodes find each other through ROLE; AOF on, so the volume holds data.
		pods = await Promise.all(
			ORDINALS.map((n) =>
				new GenericContainer(composeImage("redis"))
					.withNetwork(network)
					.withHostname(`redis-${n}`)
					.withNetworkAliases(`redis-${n}`)
					.withEnvironment({ ...HA_ENV, COLD_START_GRACE_SECONDS: "10" })
					.withCopyFilesToContainer([
						{ source: HA_SCRIPT, target: "/scripts/redis-ha.sh" },
					])
					.withCommand([
						"sh",
						"/scripts/redis-ha.sh",
						"server",
						"--appendonly",
						"yes",
					])
					.withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
					.withStartupTimeout(120_000)
					.start()
			)
		);
		await eventually(async () => (await role(pods[1])) === "slave");
		// Failover by hand: redis-1 takes over, redis-0 follows it, then redis-1 takes a write.
		await cli(pods[1], "REPLICAOF", "NO", "ONE");
		await cli(pods[0], "REPLICAOF", "redis-1", String(REDIS_PORT));
		await eventually(async () => (await role(pods[0])) === "slave");
		await asService(
			pods[1],
			"audit-logger",
			"XADD",
			journal("dlq.entries.deleted"),
			"*",
			"f",
			"1"
		);
		const marked = async (pod: StartedTestContainer) =>
			(await pod.exec(["test", "-e", "/data/was-master"])).exitCode === 0;
		await eventually(
			async () => (await marked(pods[1])) && !(await marked(pods[0]))
		);

		await Promise.all(pods.map((pod) => pod.restart()));

		await eventually(async () => (await role(pods[1])) === "master", 90_000);
		await eventually(async () => (await role(pods[0])) === "slave", 90_000);
		// A replica is empty while its full resync from the new master loads.
		await eventually(
			async () =>
				(
					await asService(
						pods[0],
						"audit-logger",
						"XLEN",
						journal("dlq.entries.deleted")
					)
				)[0] === "1",
			60_000
		);
	}, 240_000);

	it("should fall back to redis-0 after the grace when no node carries the marker", async () => {
		const pod = await new GenericContainer(composeImage("redis"))
			.withHostname("redis-0")
			.withEnvironment({ ...HA_ENV, COLD_START_GRACE_SECONDS: "3" })
			.withCopyFilesToContainer([
				{ source: HA_SCRIPT, target: "/scripts/redis-ha.sh" },
			])
			.withCommand([
				"sh",
				"/scripts/redis-ha.sh",
				"server",
				"--appendonly",
				"yes",
			])
			.withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
			.withStartupTimeout(120_000)
			.start();
		pods.push(pod);
		await asService(
			pod,
			"audit-logger",
			"XADD",
			journal("dlq.entries.deleted"),
			"*",
			"f",
			"1"
		);
		await pod.exec(["rm", "-f", "/data/was-master"]);
		await pod.restart();
		await eventually(async () => (await role(pod)) === "master", 60_000);
		expect(
			(
				await asService(
					pod,
					"audit-logger",
					"XLEN",
					journal("dlq.entries.deleted")
				)
			)[0]
		).toBe("1");
	}, 180_000);
});
