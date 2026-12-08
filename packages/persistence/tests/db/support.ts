import { join } from "node:path";
import { GenericContainer, Wait } from "testcontainers";

export const { composeImage } =
	require("../../../../scripts/compose-image.cjs") as {
		composeImage: (service: string) => string;
	};

/** Polls until `check` is truthy, or fails after `timeoutMs`. */
export async function eventually(
	check: () => unknown,
	timeoutMs = 60_000,
	intervalMs = 200
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error(`condition not met within ${timeoutMs} ms`);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

// The start script of the K8s Redis HA StatefulSets.
const HA_SCRIPT = join(__dirname, "../../../../deploy/k8s/infra/redis-ha.sh");

/** A Redis container started by redis-ha.sh, as a server or a sentinel pod. */
export const haPod = (
	env: Record<string, string>,
	command: string[],
	readyLog = "Ready to accept connections"
) =>
	new GenericContainer(composeImage("redis"))
		.withEnvironment(env)
		.withCopyFilesToContainer([
			{ source: HA_SCRIPT, target: "/scripts/redis-ha.sh" },
		])
		.withCommand(["sh", "/scripts/redis-ha.sh", ...command])
		.withWaitStrategy(Wait.forLogMessage(readyLog))
		.withStartupTimeout(120_000);
