import { readFileSync } from "node:fs";
import type { DbConnectionConfig } from "@trading-model/primitives/db-connection-config";
import {
	DbName,
	DbPassword,
	DbUser,
	Hostname,
	Port,
} from "@trading-model/primitives/primitives";

/**
 * `DB_SSL_CA` is the path of the PEM CA that signed the server certificate:
 * when set, the connection uses TLS and verifies the certificate and the host
 * name. An unreadable file throws: the service must not start in plain text
 * when TLS was asked for. `DB_SSL_CERT` and `DB_SSL_KEY` (paths) are the client
 * certificate of the MySQL user (issue #767): both or none.
 * `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true` lets mysql2 fetch the server RSA key
 * without TLS (compose and DB specs only).
 */
export function createDbConfigFromEnv(): DbConnectionConfig & {
	allowPublicKeyRetrieval?: boolean;
} {
	const {
		DB_SSL_CA: caPath,
		DB_SSL_CERT: certPath,
		DB_SSL_KEY: keyPath,
	} = process.env;
	if (Boolean(certPath) !== Boolean(keyPath)) {
		throw new Error("DB_SSL_CERT and DB_SSL_KEY must be set together");
	}
	const user = process.env.DB_USER ?? "root";
	const password = process.env.DB_PASSWORD ?? "";
	if (
		process.env.NODE_ENV === "production" &&
		(user === "root" || password === "")
	) {
		throw new Error(
			"DB_USER must be a dedicated non-root user and DB_PASSWORD non-empty in production"
		);
	}
	return {
		host: Hostname.of(process.env.DB_HOST ?? "127.0.0.1"),
		port: Port.of(Number(process.env.DB_PORT) || 3306),
		user: DbUser.of(user),
		password: DbPassword.of(password),
		database: DbName.of(process.env.DB_NAME ?? "financial_scraper"),
		// mysql2 >= 3.25 refuses the RSA key exchange over plain TCP: only the compose stack (no TLS) opts in.
		...(process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === "true"
			? { allowPublicKeyRetrieval: true }
			: {}),
		...(caPath
			? {
					ssl: {
						ca: readFileSync(caPath, "utf8"),
						...(certPath && keyPath
							? {
									cert: readFileSync(certPath, "utf8"),
									key: readFileSync(keyPath, "utf8"),
								}
							: {}),
					},
				}
			: {}),
	};
}
