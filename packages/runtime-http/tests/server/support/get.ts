import http from "node:http";
import type { AddressInfo } from "node:net";

export async function get(app: http.RequestListener, path: string) {
	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const res = await fetch(`http://localhost:${port}${path}`);
		const type = res.headers.get("content-type");
		return { status: res.status, type, body: await res.text() };
	} finally {
		server.close();
	}
}
