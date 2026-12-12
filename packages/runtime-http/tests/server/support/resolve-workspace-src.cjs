// Preloaded with `-r` in worker threads: resolves @trading-model/* to package sources.
const path = require("node:path");

require("../../../../../scripts/jest-workspace-mapper.cjs").installWorkspaceResolver(
	path.join(__dirname, "..", "..", "..")
);
