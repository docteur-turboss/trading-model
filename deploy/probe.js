// HTTPS GET (POST of <json> when given) with the workload SVID as client cert: node /app/probe.js <url> [json]. Exit 0 if status < 300.
// Server chain checked against the SPIFFE CA (ca.crt); the host name check is a trust-domain URI SAN check.
const f = require("fs"), d = "/var/run/secrets/spiffe.io/";
const checkServerIdentity = (_host, c) => /(^|, )URI:spiffe:\/\/trading-model\.local\//.test(c.subjectaltname || "") ? undefined : new Error("server SVID not in trust domain");
const [, , url, body] = process.argv;
const q = require("https").request(url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, cert: f.readFileSync(d + "tls.crt"), key: f.readFileSync(d + "tls.key"), ca: f.readFileSync(d + "ca.crt"), checkServerIdentity }, r => { r.pipe(process.stdout); process.exitCode = r.statusCode < 300 ? 0 : 1; }).on("error", () => process.exit(1));
q.end(body);
