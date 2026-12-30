/**
 * Jest globalSetup for database-backed specs: starts the containers listed in
 * the project's `globals.__TEST_DATABASES__` (see `jest-db-config.cjs`) and
 * exports their connection strings as env vars, which the test workers inherit.
 *
 * Images are read from docker-compose.yml so tests and the stack never drift.
 */
const { MySqlContainer } = require("@testcontainers/mysql");
const { RedisContainer } = require("@testcontainers/redis");
const { composeImage } = require("./compose-image.cjs");

const STARTERS = {
	async redis() {
		const container = await new RedisContainer(composeImage("redis")).withResourcesQuota({ memory: 0.25 }).start();
		return { container, env: { TEST_REDIS_URL: container.getConnectionUrl() } };
	},
	async mysql() {
		const container = await new MySqlContainer(composeImage("mysql")).withResourcesQuota({ memory: 1 }).start();
		return { container, env: { TEST_MYSQL_URI: container.getConnectionUri(), TEST_MYSQL_ROOT_URI: container.getConnectionUri(true) } };
	},
};

module.exports = async function globalSetup(_globalConfig, projectConfig) {
	const databases = projectConfig.globals.__TEST_DATABASES__ ?? [];
	const started = await Promise.all(databases.map((db) => STARTERS[db]()));
	globalThis.__TEST_DB_CONTAINERS__ = started.map(({ container }) => container);
	for (const { env } of started) Object.assign(process.env, env);
};
