const path = require("node:path");

require("../../../../../../scripts/jest-workspace-mapper.cjs").installWorkspaceResolver(
	path.join(__dirname, "..", "..", "..", "..")
);
