import http from "node:http";
import type { AddressInfo } from "node:net";

export async function get(app: http.RequestListener, path: string) {
	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const { port } = server.address() as AddressInfo;
	const res = await fetch(`http://localhost:${port}${path}`);
	const body = await res.text();
	server.close();
	return { status: res.status, type: res.headers.get("content-type"), body };
}
