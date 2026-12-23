import { execFileSync } from "node:child_process";

/**
 * Services only accept SPIFFE mTLS clients (ADR-0011), so the host cannot call
 * them. In-mesh requests are sent from a service container with its SVID
 * (`meshRequest`); external traffic goes through the edge proxy, which
 * forwards /v1 to the gateway with its own SVID (`externalRequest`).
 */

export interface HttpResult {
	status: number;
	body: string;
}

export const e2eTestTimeout = 30000;

/** Containers whose SVID identifies the in-mesh caller (see DEFAULT_ACL). */
export const CALLER = {
	scraper: "trading-scraper",
	trainer: "trading-trainer",
	gateway: "trading-gateway",
} as const;

/** Every application container and its compose healthcheck. */
export const SERVICE_CONTAINERS = [
	"trading-scraper",
	"trading-trainer",
	"trading-gateway",
	"trading-audit",
	"trading-edge",
] as const;

/** Host entry point: edge proxy (the gateway is reached under /v1). */
const EDGE_URL = `http://localhost:${process.env.EDGE_PORT ?? 8449}`;

/** API key the E2E overlay configures on the gateway (AUTH_TOKENS). */
const GATEWAY_API_KEY =
	process.env.E2E_API_KEY ?? "e2e-api-key-0123456789abcdef0123456789abcdef";

// The service images have no curl: an https request run by node from the container, with its SVID.
// argv: method, url, headers (JSON), "1" to present no client certificate. Prints the body, then the status.
const MESH_SCRIPT = `const f=require("fs"),d="/var/run/secrets/spiffe.io/",[m,u,h,n]=process.argv.slice(1);
const q=require("https").request(u,{method:m,headers:JSON.parse(h),ca:f.readFileSync(d+"ca.crt"),checkServerIdentity:()=>{},...(n?{}:{cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key")})},r=>{r.pipe(process.stdout,{end:false});r.on("end",()=>process.stdout.write("\\n__HTTP_STATUS__:"+r.statusCode))});
q.on("error",()=>process.exit(1));process.stdin.pipe(q)`;
const STATUS_MARKER = "\n__HTTP_STATUS__:";

export interface MeshRequestOptions {
	method?: string;
	body?: unknown;
	headers?: Record<string, string>;
	/** Present no client certificate (only trust the bundle). */
	withoutCert?: boolean;
}

/** Sends an HTTPS request from `container`, authenticated by that container's SVID. */
export function meshRequest(
	container: string,
	url: string,
	options: MeshRequestOptions = {}
): HttpResult {
	const headers: Record<string, string> = { ...options.headers };
	if (options.body !== undefined) {
		headers["Content-Type"] = "application/json";
	}
	const args = [
		"exec",
		"-i",
		container,
		"node",
		"-e",
		MESH_SCRIPT,
		options.method ?? "GET",
		url,
		JSON.stringify(headers),
		options.withoutCert ? "1" : "",
	];
	let output: string;
	// A refused TLS handshake makes node exit non-zero: keep what it printed.
	try {
		output = execFileSync("docker", args, {
			encoding: "utf8",
			input: options.body === undefined ? "" : JSON.stringify(options.body),
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		output = (error as { stdout?: string }).stdout ?? "";
	}
	const index = output.lastIndexOf(STATUS_MARKER);
	if (index < 0) {
		return { status: 0, body: output };
	}
	return {
		body: output.slice(0, index),
		status: Number(output.slice(index + STATUS_MARKER.length)),
	};
}

/** Sends a request from the host through the edge proxy. */
export async function externalRequest(
	path: string,
	options: MeshRequestOptions = {}
): Promise<HttpResult> {
	const res = await fetch(`${EDGE_URL}${path}`, {
		method: options.method ?? "GET",
		headers: {
			...(options.body === undefined
				? {}
				: { "Content-Type": "application/json" }),
			...options.headers,
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	return { status: res.status, body: await res.text() };
}

/** `externalRequest` with the API key of the E2E overlay. */
export const apiRequest = (path: string, options: MeshRequestOptions = {}) =>
	externalRequest(path, {
		...options,
		headers: { "x-api-key": GATEWAY_API_KEY, ...options.headers },
	});

/** Runs `docker <args>` and returns its stdout. */
export const docker = (...args: string[]) =>
	execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});

/** Docker health status of a container (`healthy`, `unhealthy`, `starting`). */
export const containerHealth = (container: string) =>
	docker("inspect", "--format", "{{.State.Health.Status}}", container).trim();

/** Polls `probe` until it returns a value; a throwing probe counts as not ready yet. */
export async function eventually<T>(
	description: string,
	probe: () => T | undefined | Promise<T | undefined>,
	{ timeoutMs = e2eTestTimeout, intervalMs = 1000 } = {}
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await probe();
			if (value !== undefined) {
				return value;
			}
		} catch (error) {
			lastError = error;
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for ${description}` +
			(lastError ? `: ${String(lastError)}` : "")
	);
}

/** Waits until Docker reports `container` healthy. */
export function untilHealthy(
	container: string,
	options?: { timeoutMs: number; intervalMs: number }
): Promise<true> {
	return eventually(
		`${container} healthy`,
		() => (containerHealth(container) === "healthy" ? true : undefined),
		options
	);
}

/** Rows of `table` matching the SQL `where` in the application MySQL database. */
export function countRows(table: string, where: string): number {
	const query = `SELECT COUNT(*) FROM ${table} WHERE ${where}`;
	return Number(
		docker(
			"exec",
			"trading-mysql",
			"sh",
			"-c",
			`MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -N -B -uroot "$MYSQL_DATABASE" -e "${query}"`
		).trim()
	);
}

/** Rows of `symbol` in MySQL `market_candles`. */
export const persistedCandles = (symbol: string) =>
	countRows("market_candles", `symbol='${symbol}'`);
