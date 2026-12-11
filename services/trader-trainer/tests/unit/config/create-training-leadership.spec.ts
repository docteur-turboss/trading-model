import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("@trading-model/contracts/logger-registry", () => ({
	...jest.requireActual<object>("@trading-model/contracts/logger-registry"),
	getLogger: () => ({
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		debug: jest.fn(),
	}),
}));

// The container's message bus client reads the environment at import.
jest.mock("../../../src/config/message-manager", () => ({
	busClient: {},
}));

const MOCK_LEASE_API = jest.fn<(name: string) => unknown>(() => ({}));
const MOCK_KUBERNETES_LEASE = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/kubernetes-lease", () => ({
	kubernetesLeaseApi: MOCK_LEASE_API,
	KubernetesLease: MOCK_KUBERNETES_LEASE,
}));

import {
	createTraderTrainerContainer,
	createTrainingLeadership,
} from "../../../src/config/container";

const TRAINING = {
	start: jest.fn<() => void>(),
	stop: jest.fn(async () => {
		// Nothing to end.
	}),
};

describe("createTrainingLeadership (ADR-0058)", () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it("trains at once without a Lease name (compose, dev)", async () => {
		const leadership = createTrainingLeadership(
			{ TRAINER_LEASE_NAME: "", INSTANCE_ID: "trader-trainer-1" },
			TRAINING
		);
		leadership.start();
		await new Promise((resolve) => setTimeout(resolve, 10));
		await leadership.stop();

		expect(MOCK_LEASE_API).not.toHaveBeenCalled();
		expect(TRAINING.start).toHaveBeenCalledTimes(1);
		expect(TRAINING.stop).toHaveBeenCalledTimes(1);
	});

	it("competes for the named Lease under the pod name", () => {
		createTrainingLeadership(
			{
				TRAINER_LEASE_NAME: "trader-trainer",
				INSTANCE_ID: "trader-trainer-abc",
			},
			TRAINING
		);

		expect(MOCK_LEASE_API).toHaveBeenCalledWith("trader-trainer");
		expect(MOCK_KUBERNETES_LEASE).toHaveBeenCalledWith(
			"trader-trainer-abc",
			expect.anything()
		);
	});
});

describe("createTraderTrainerContainer with FEATURE_SHARED_TRUNK", () => {
	const create = (assets = "") => {
		const start = Date.now() - 1000 * 60_000;
		const candles = Array.from({ length: 1000 }, (_, i) => ({
			timestamp: start + i * 60_000,
			closeTimestamp: start + (i + 1) * 60_000 - 1,
			open: 1,
			high: 1,
			low: 1,
			close: 1,
			volume: 1,
		}));
		return createTraderTrainerContainer(
			{
				FEATURE_SHARED_TRUNK: true,
				TRAINER_SYMBOLS: "BTCUSDT,ETHUSDT",
				TRAINER_ASSETS: assets,
				TRAINER_ASSET_COSTS: {},
				TRAINER_SYMBOL_ASSETS: "",
				PROMOTED_MODELS: "",
				TRAINER_DATA_WINDOW: 1000,
				TRAINER_VALIDATION_SPLIT: 0.2,
				TRAINER_TEST_SPLIT: 0.15,
				TRAINER_WALK_FORWARD_FOLDS: 1,
			} as never,
			{ loadWindow: async () => candles } as never,
			{} as never
		);
	};

	it("trains the symbols as one group", async () => {
		const { trainer, trainingLoop, symbols } = create();
		const trainGroup = jest
			.spyOn(trainer, "trainGroup")
			.mockResolvedValue({ success: true } as never);

		trainingLoop.start({ symbols, intervalMs: 60_000, maxDataAgeMs: 120_000 });
		await new Promise((resolve) => setImmediate(resolve));
		await trainingLoop.stop();

		expect(trainGroup).toHaveBeenCalledWith(symbols);
	});

	it("refuses a group mixing daily and intraday symbols", () => {
		expect(() => create("AAPL:equity")).toThrow("cannot mix daily");
	});
});
