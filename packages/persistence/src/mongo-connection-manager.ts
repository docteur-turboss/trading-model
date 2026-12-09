import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { retryWithBackoff } from "@trading-model/contracts/retry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { type Db, MongoClient } from "mongodb";

export interface MongoConnectionConfig {
	/**
	 * MongoDB connection string. Not a URLString: a replica set lists several
	 * hosts (`mongodb://a:27017,b:27017/db`), which is no WHATWG URL.
	 */
	uri: string;
	/**
	 * Credentials of the client's own user (issue #669). Kept out of `uri`, which
	 * is logged and sits in a ConfigMap; the user lives in `admin`, so `uri`
	 * carries `authSource=admin`.
	 */
	auth?: { username: string; password: string };
	dbName: string;
	/** Default: `MONGO_POOL_SIZE`, else 50. */
	poolSize?: number;
	minPoolSize?: number;
	/** Attempts before `getConnection` rejects; `Infinity` for a background connect that outlives an outage. */
	maxRetries?: number;
}

export class MongoConnectionManager {
	private _client: MongoClient | null = null;
	private _connecting: Promise<MongoClient> | null = null;
	private _connected = false;
	private _db: Db | null = null;
	private readonly _config: MongoConnectionConfig;

	constructor(config: MongoConnectionConfig) {
		this._config = config;
	}

	getConnection(): Promise<MongoClient> {
		if (this._client) {
			return Promise.resolve(this._client);
		}
		this._connecting ??= this._connectWithRetry().catch((err) => {
			// A rejected promise left in cache would fail every later call.
			this._connecting = null;
			throw err;
		});
		return this._connecting;
	}

	async getDb(): Promise<Db> {
		const client = await this.getConnection();
		this._db ??= client.db(this._config.dbName);
		return this._db;
	}

	isConnected(): boolean {
		return this._connected && this._client !== null;
	}

	/** The connection is dropped either way; a failed disconnect may leak a socket. */
	async close(): Promise<void> {
		if (!this._client) {
			return;
		}
		try {
			await this._client.close();
		} catch (err) {
			getLogger().warn("Disconnect failed, dropping the connection", {
				error: normalizeError(err).message,
			});
		}
		this._client = null;
		this._connecting = null;
		this._connected = false;
		this._db = null;
	}

	private async _connectWithRetry(): Promise<MongoClient> {
		const { result: client, lastError } = await retryWithBackoff(
			() => this._connect(),
			{
				maxRetries: this._config.maxRetries ?? 10,
				baseDelayMs: DurationMs.of(1000),
				maxDelayMs: DurationMs.of(30000),
			}
		);
		if (!client) {
			throw lastError ?? new Error("Failed to connect after retries");
		}
		this._client = client;
		this._connected = true;
		return client;
	}

	private async _connect(): Promise<MongoClient> {
		const { uri, auth, dbName, minPoolSize } = this._config;
		const poolSize =
			this._config.poolSize ??
			Number.parseInt(process.env.MONGO_POOL_SIZE ?? "50", 10);
		const client = new MongoClient(uri, {
			serverSelectionTimeoutMS: 5000,
			connectTimeoutMS: 5000,
			socketTimeoutMS: 30_000,
			retryWrites: true,
			retryReads: true,
			maxPoolSize: poolSize,
			minPoolSize: minPoolSize ?? 2,
			...(auth && { auth }),
		});
		// The driver reconnects on its own and emits no "reconnect": follow
		// the topology it monitors instead.
		client.on("topologyDescriptionChanged", (event) => {
			this._connected = event.newDescription.hasDataBearingServers;
		});
		await client.connect();
		getLogger().info("MongoDB connection established", {
			database: dbName,
			poolSize,
		});
		return client;
	}
}
