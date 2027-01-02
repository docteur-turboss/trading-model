import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../../src/config/env", () => ({
	ENV: {
		EXECUTION_MODE: "live",
		DEPLOYMENT_ENV: "production",
		BROKER_API_KEY: "key",
		RISK_STATE_DIR: "state",
		RISK_LIMITS_JSON: "{}",
		RISK_ALLOCATED_CAPITAL: 10_000,
		RISK_INSTRUMENTS: '{"BTCUSDT":{"maxQuantity":0.01}}',
		RISK_TICK_MS: 1000,
	},
}));
const MOCK_AUDIT_LOST = jest.fn<() => Promise<void>>();
const MOCK_CREATE_SERVER = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/service-server-factory", () => ({
	createServiceServer: MOCK_CREATE_SERVER,
}));
jest.mock("@trading-model/runtime-http/config/tls-paths", () => ({
	buildTlsFromEnv: () => ({}),
}));
jest.mock("../../src/adapters/outbound/scraper-prices", () => ({
	ScraperPrices: jest.fn(),
}));
jest.mock("../../src/adapters/outbound/scraper-sectors", () => ({
	ScraperSectors: jest.fn(() => ({ refresh: jest.fn() })),
}));
jest.mock("../../src/application/risk-execution", () => ({
	RiskExecution: jest.fn(() => ({
		start: jest.fn(),
		auditLost: MOCK_AUDIT_LOST,
	})),
}));
jest.mock("../../src/adapters/outbound/json-file", () => ({
	...(jest.requireActual("../../src/adapters/outbound/json-file") as object),
	acquireStateLock: jest.fn(),
}));
jest.mock("../../src/application/risk-loop", () => ({
	startRiskLoop: jest.fn(),
}));
jest.mock("../../src/config/audit", () => ({ createRiskOutbox: jest.fn() }));

import { createRiskOutbox } from "../../src/config/audit";
import { createRiskExecutionApp } from "../../src/config/container";
import { ENV } from "../../src/config/env";

describe("createRiskExecutionApp", () => {
	it("refuses EXECUTION_MODE=live even in production with live keys (ADR-0064 §9)", async () => {
		await expect(createRiskExecutionApp()).rejects.toThrow(/ADR-0064 §9/);
	});

	it("checks only the SVID in readiness: the kill switch stays reachable when not reconciled", async () => {
		Object.assign(ENV, { EXECUTION_MODE: "paper", BROKER_API_KEY: undefined });
		await createRiskExecutionApp();
		expect(
			MOCK_CREATE_SERVER.mock.calls[0][0].readiness.map(
				(check: { name: string }) => check.name
			)
		).toEqual(["svid"]);
	});

	it("engages the kill switch once risk exists when the outbox drops during startup", async () => {
		MOCK_AUDIT_LOST.mockResolvedValue(undefined);
		jest.mocked(createRiskOutbox).mockImplementationOnce((async (
			...args: any[]
		) => {
			args[2]();
			return {};
		}) as any);
		await createRiskExecutionApp();
		expect(MOCK_AUDIT_LOST).toHaveBeenCalledTimes(1);
	});
});
