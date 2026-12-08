import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import type Redis from "ioredis";
import {
	GenericContainer,
	Network,
	type StartedNetwork,
	type StartedTestContainer,
} from "testcontainers";
import type { RedisConnectionConfig } from "../../src/redis-config";
import { createRedisClient } from "../../src/redis-connection-manager";
import { redisConnectionFromEnv } from "../../src/redis-env";
import { composeImage, eventually, haPod } from "./support";

// The K8s Redis HA start script, run here on a Docker network where each
// container plays a pod: same hostnames, same DNS names.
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
	...Object.fromEntries(
		Object.entries(PASSWORDS).map(([user, password]) => [
			`REDIS_${user.toUpperCase().replace("-", "_")}_PASSWORD`,
			password,
		])
	),
	REDIS_HOSTS: ORDINALS.map((n) => `redis-${n}`).join(" "),
	SENTINEL_HOSTS: ORDINALS.map((n) => `redis-sentinel-${n}`).join(" "),
	DOWN_AFTER_MS: "1000",
	FAILOVER_TIMEOUT_MS: "5000",
	SENTINEL_CONF: "/tmp/sentinel.conf",
};

const startPod = (
	network: StartedNetwork,
	name: string,
	port: number,
	command: string[],
	readyLog?: string
) =>
	haPod(HA_ENV, command, readyLog)
		.withNetwork(network)
		.withHostname(name)
		.withNetworkAliases(name)
		.withExposedPorts(port)
		.start();

const startRedis = (network: StartedNetwork, n: number) =>
	startPod(network, `redis-${n}`, REDIS_PORT, ["server", "--appendonly", "no"]);
const startSentinel = (network: StartedNetwork, n: number) =>
	startPod(
		network,
		`redis-sentinel-${n}`,
		SENTINEL_PORT,
		["sentinel"],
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

/** First reply line of a space-separated command run as `user`. */
const reply = async (
	node: StartedTestContainer,
	user: string | undefined,
	command: string,
	password = PASSWORDS.internal
) => (await cliAs(node, user, password, ...command.split(" ")))[0];

const serviceReply = (
	node: StartedTestContainer,
	service: keyof typeof PASSWORDS,
	command: string
) => reply(node, service, command, PASSWORDS[service]);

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
				(await serviceReply(
					redis[1],
					"audit-logger",
					`XLEN ${journal("dlq.entry.added")}`
				)) === "1"
		);
	});

	it("should keep each service on its own key prefix and commands", async () => {
		const master = await masterNode();
		const own = journal("dlq.entry.added");
		const bus = journal("");
		const denied = /^NOPERM/;
		// Anything but a refusal.
		const allowed = /^(?!NOPERM)/;
		const added = /^\d+-\d+$/;
		type User = keyof typeof PASSWORDS | "operator";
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
			// Risk publishers (#2676): order events for risk-execution, promotion for decision-consumer, nothing else.
			["risk-execution", `XADD ${bus}risk.order.transitioned * m 1`, added],
			["risk-execution", `XADD ${bus}risk.promotion.loaded * m 1`, denied],
			["decision-consumer", `XADD ${bus}risk.promotion.loaded * m 1`, added],
			["decision-consumer", `XADD ${bus}risk.order.transitioned * m 1`, denied],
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
		];
		for (const [user, command, expected] of checks) {
			const password = user === "operator" ? undefined : PASSWORDS[user];
			// The command is in the compared object so a failure names it.
			expect({
				command,
				reply: await reply(master, user, command, password),
			}).toEqual({ command, reply: expect.stringMatching(expected) });
		}
		// The default user is off; the internal user reaches no key.
		const anonymous = /NOAUTH|WRONGPASS/;
		expect(await reply(master, undefined, "PING", "")).toMatch(anonymous);
		expect((await cli(master, "GET", own))[0]).toMatch(denied);
		// Sentinels refuse a client without credentials too.
		expect(
			await reply(
				sentinels[0],
				undefined,
				`-p ${SENTINEL_PORT} SENTINEL masters`,
				""
			)
		).toMatch(anonymous);
	});

	// The redis_exporter sidecars (ADR-0056): metrics only, on nodes and sentinels.
	it("should let the exporter user read metrics and nothing else", async () => {
		const master = await masterNode();
		const sentinel = sentinels[0];
		const port = `-p ${SENTINEL_PORT}`;
		const denied = /^NOPERM/;
		const checks: [StartedTestContainer, string, RegExp][] = [
			[master, "INFO replication", /^# Replication/],
			[master, "SLOWLOG LEN", /^\d+$/],
			[master, `GET ${journal("dlq.entry.added")}`, denied],
			// CONFIG GET would hand out masterauth, the internal password.
			[master, "CONFIG GET masterauth", denied],
			[master, "REPLICAOF NO ONE", denied],
			[
				sentinel,
				`${port} SENTINEL CKQUORUM mymaster`,
				/^OK 3 usable Sentinels/,
			],
			[sentinel, `${port} SENTINEL MASTERS`, /^name$/],
			[sentinel, `${port} SENTINEL FAILOVER mymaster`, denied],
			[sentinel, `${port} SENTINEL SET mymaster quorum 1`, denied],
		];
		for (const [node, command, expected] of checks) {
			expect({
				command,
				reply: await serviceReply(node, "exporter", command),
			}).toEqual({ command, reply: expect.stringMatching(expected) });
		}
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
					await serviceReply(
						redis[0],
						"audit-logger",
						`XLEN ${journal("dlq.replay.completed")}`
					)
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
		const len = await serviceReply(
			await masterNode(),
			"audit-logger",
			`XLEN ${key}`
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
	const dataKey = journal("dlq.entries.deleted");
	// AOF on, so the volume holds data across a restart.
	const coldPod = (name: string, graceSeconds: string) =>
		haPod({ ...HA_ENV, COLD_START_GRACE_SECONDS: graceSeconds }, [
			"server",
			"--appendonly",
			"yes",
		]).withHostname(name);
	const write = (pod: StartedTestContainer) =>
		serviceReply(pod, "audit-logger", `XADD ${dataKey} * f 1`);
	const length = (pod: StartedTestContainer) =>
		serviceReply(pod, "audit-logger", `XLEN ${dataKey}`);

	afterAll(async () => {
		await Promise.all(pods.map((pod) => pod.stop().catch(() => {})));
		await network?.stop();
	}, 120_000);

	it("should promote the node that was master, not redis-0, after every pod restarts together", async () => {
		network = await new Network().start();
		// No sentinel: nodes find each other through ROLE.
		pods = await Promise.all(
			ORDINALS.map((n) =>
				coldPod(`redis-${n}`, "10")
					.withNetwork(network)
					.withNetworkAliases(`redis-${n}`)
					.start()
			)
		);
		await eventually(async () => (await role(pods[1])) === "slave");
		// Failover by hand: redis-1 takes over, redis-0 follows it, then redis-1 takes a write.
		await cli(pods[1], "REPLICAOF", "NO", "ONE");
		await cli(pods[0], "REPLICAOF", "redis-1", String(REDIS_PORT));
		await eventually(async () => (await role(pods[0])) === "slave");
		await write(pods[1]);
		const marked = async (pod: StartedTestContainer) =>
			(await pod.exec(["test", "-e", "/data/was-master"])).exitCode === 0;
		await eventually(
			async () => (await marked(pods[1])) && !(await marked(pods[0]))
		);

		await Promise.all(pods.map((pod) => pod.restart()));

		await eventually(async () => (await role(pods[1])) === "master", 90_000);
		await eventually(async () => (await role(pods[0])) === "slave", 90_000);
		// A replica is empty while its full resync from the new master loads.
		await eventually(async () => (await length(pods[0])) === "1");
	}, 240_000);

	it("should fall back to redis-0 after the grace when no node carries the marker", async () => {
		const pod = await coldPod("redis-0", "3").start();
		pods.push(pod);
		await write(pod);
		await pod.exec(["rm", "-f", "/data/was-master"]);
		await pod.restart();
		await eventually(async () => (await role(pod)) === "master");
		expect(await length(pod)).toBe("1");
	}, 180_000);
});
