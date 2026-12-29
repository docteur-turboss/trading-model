import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { Signal } from "@trading-model/contracts/wire/signals";

const MOCK_LOGGER = {
	debug: jest.fn<(...args: any[]) => any>(),
	error: jest.fn<(...args: any[]) => any>(),
	warn: jest.fn<(...args: any[]) => any>(),
};
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => MOCK_LOGGER,
}));

import {
	SignalCollector,
	type SignalCollectorDeps,
} from "../../../src/application/signal-collector";
import {
	recordSourceTerms,
	restoreFreshness,
	scheduledSources,
	signalUserAgent,
	zeroCollectionFailures,
} from "../../../src/application/signal-sources-setup";
import {
	SIGNAL_COLLECTIONS_TOTAL,
	SIGNAL_LAST_SUCCESS,
	SIGNAL_NEWEST_OBSERVED,
	SIGNAL_SOURCE_DISABLED,
	SIGNAL_SOURCE_MAX_AGE,
	SIGNAL_SOURCE_QUARANTINED,
	SIGNAL_SOURCES,
} from "../../../src/config/metrics";
import {
	type DocumentAdapter,
	HttpStatusError,
	NOT_MODIFIED,
	type Observation,
	type SourceAdapter,
} from "../../../src/domain/ports/signal-source.port";
import type { Source } from "../../../src/domain/signals";

const NOW = Date.parse("2026-11-04T12:03:00.000Z");
const OBSERVED_AT = Date.parse("2026-11-04T12:00:00.000Z");

const SOURCE: Source = {
	id: "test-source",
	adapter: "test-adapter",
	schedule: "*/5 * * * *",
	reliabilityScore: 0.3,
	covers: [{ assetType: "crypto", dimension: "social" }],
	accessPolicy: {
		terms: "public-domain",
		termsUrl: "https://a.test/terms",
		auth: "none",
		maxRequestsPerMinute: 30,
	},
	requests: [
		{
			subject: { assetId: "BTC" },
			dimension: "social",
			url: "https://a.test/btc",
			params: {},
		},
		{
			subject: { sector: "crypto" },
			dimension: "social",
			url: "https://a.test/all",
			params: {},
		},
	],
};

const PAYLOAD = {
	metric: "pageviews",
	value: 67,
	unit: "views",
	platform: "en.wikipedia",
	topic: "Bitcoin",
	period: { start: "2026-11-03", end: "2026-11-03" },
};

const OBSERVATION: Observation = {
	key: "2026-11-03",
	observedAt: OBSERVED_AT,
	payload: PAYLOAD,
};

const normalize = jest.fn<SourceAdapter["normalize"]>();
const confirm = jest.fn<(url: string) => void>();
const worker = Object.assign(jest.fn<(...args: any[]) => Promise<unknown>>(), {
	confirm,
});
const save = jest.fn<(signals: unknown, restate?: boolean) => Promise<void>>();
const sleep = jest.fn<(ms: number) => Promise<void>>();
const saveDocuments = jest.fn<(documents: unknown) => Promise<void>>();

let clock = NOW;

const DOCUMENT = {
	key: "g1",
	url: "https://a.test/1",
	title: "t",
	text: "Acme sued",
	publishedAt: null,
	contentHash: "h",
	language: null,
};

function collector(
	overrides: Partial<SignalCollectorDeps> = {}
): SignalCollector {
	return new SignalCollector({
		worker,
		adapters: new Map<string, SourceAdapter | DocumentAdapter>([
			["test-adapter", { dimensions: ["social"], normalize }],
			[
				"test-documents",
				{ dimensions: ["social"], normalizeDocuments: () => [DOCUMENT] },
			],
		]),
		store: {
			save,
			findForAsset: jest.fn<(...args: any[]) => any>(),
			newestBySource: jest.fn<(...args: any[]) => any>(),
		},
		assets: new Map(),
		documents: {
			save: saveDocuments,
			findSince: jest.fn(async () => []),
		},
		now: () => clock,
		sleep,
		...overrides,
	});
}

async function counted(): Promise<Record<string, number>> {
	const { values } = await SIGNAL_COLLECTIONS_TOTAL.get();
	return Object.fromEntries(
		values.map((v) => [`${v.labels.source}:${v.labels.result}`, v.value])
	);
}

async function gauge(metric: typeof SIGNAL_LAST_SUCCESS): Promise<number[]> {
	return (await metric.get()).values.map((v) => v.value);
}

async function ticks(c: SignalCollector, count: number, source: Source) {
	for (let i = 0; i < count; i++) {
		await c.collect(source);
	}
}

const ONE_REQUEST: Source = { ...SOURCE, requests: [SOURCE.requests[0]] };

describe("recordSourceTerms", () => {
	const restricted: Source = {
		...SOURCE,
		id: "paid-feed",
		accessPolicy: {
			...SOURCE.accessPolicy,
			terms: "non-commercial",
			restrictions: "personal use",
			commercialLicence: "unknown",
		},
	};

	const start = (accepted: string, production: boolean) => () =>
		recordSourceTerms([SOURCE, restricted, restricted], {
			active: [restricted],
			accepted,
			production,
		});

	it("counts sources by terms, refuses an active unaccepted one in production only", async () => {
		expect(start("other", true)).toThrow(
			/paid-feed.*SIGNAL_NON_COMMERCIAL_ACCEPTED/
		);
		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ sources: expect.any(Array) })
		);
		const { values } = await SIGNAL_SOURCES.get();
		expect(
			values.map((v) => [v.labels.terms, v.labels.commercial_licence, v.value])
		).toEqual(
			expect.arrayContaining([
				[SOURCE.accessPolicy.terms, "n/a", 1],
				["non-commercial", "unknown", 2],
			])
		);
		expect(start("x, paid-feed", true)).not.toThrow();
		expect(start("", false)).not.toThrow();
	});
});

beforeEach(() => {
	jest.clearAllMocks();
	clock = NOW;
	SIGNAL_SOURCE_QUARANTINED.reset();
	SIGNAL_COLLECTIONS_TOTAL.reset();
	SIGNAL_LAST_SUCCESS.reset();
	SIGNAL_NEWEST_OBSERVED.reset();
	SIGNAL_SOURCE_MAX_AGE.reset();
	worker.mockResolvedValue({ payload: true });
	normalize.mockReturnValue([OBSERVATION]);
	save.mockResolvedValue(undefined);
	sleep.mockResolvedValue(undefined);
});

describe("SignalCollector", () => {
	it("keeps a revised value as a second signal only for a source that appends revisions", async () => {
		const savedId = async (source: Source, value: number) => {
			normalize.mockReturnValue([
				{ ...OBSERVATION, payload: { ...PAYLOAD, value } },
			]);
			await collector().collect(source);
			return (save.mock.calls[save.mock.calls.length - 1][0] as Signal[])[0].id;
		};
		for (const [revisions, same] of [
			[undefined, true],
			["append", false],
		] as const) {
			const source = { ...ONE_REQUEST, revisions };
			expect((await savedId(source, 67)) === (await savedId(source, 68))).toBe(
				same
			);
		}
	});

	it("wraps each canonical payload in a signal of the request's dimension and stores it", async () => {
		await collector().collect(SOURCE);

		expect(worker).toHaveBeenCalledWith(
			SOURCE.requests[0],
			"none",
			SOURCE,
			undefined
		);
		expect(normalize).toHaveBeenCalledWith(
			{ payload: true },
			{ params: {}, ingestedAt: NOW }
		);
		expect(save).toHaveBeenNthCalledWith(
			1,
			[
				{
					id: "9ff9650f34c6f9cdcce41abbacc130e549d9a60a61d899794642bf4d40c138dc",
					schemaVersion: 1,
					sourceId: "test-source",
					dimension: "social",
					assetId: "BTC",
					sector: null,
					area: null,
					observedAt: "2026-11-04T12:00:00.000Z",
					ingestedAt: "2026-11-04T12:03:00.000Z",
					// The source reliability, kept for the consumers to weigh.
					confidenceScore: 0.3,
					payload: PAYLOAD,
				},
			],
			undefined
		);
		// 30 a minute: 2 s between the two requests, none before the first.
		expect(sleep.mock.calls).toEqual([[2000]]);
		await expect(counted()).resolves.toEqual({ "test-source:success": 2 });
	});

	it("writes the records of a document adapter to the document store only", async () => {
		const source = { ...ONE_REQUEST, adapter: "test-documents" };

		await collector().collect(source);

		const { key, text, ...record } = DOCUMENT;
		expect(saveDocuments).toHaveBeenCalledWith([
			{
				...record,
				id: expect.stringMatching(/^[0-9a-f]{64}$/),
				sourceId: "test-source",
				enrichment: expect.objectContaining({ eventTypes: ["litigation"] }),
			},
		]);
		// No observation, only the aggregates of the day (none here).
		expect(save.mock.calls).toEqual([[[]]]);
		await expect(
			collector().backfillPage(source, source.requests[0])
		).rejects.toThrow("no backfill");
	});

	it("recounts the day once per collection, not once per feed", async () => {
		const findSince = jest.fn<(...args: any[]) => any>(async () => []);
		const source = {
			...ONE_REQUEST,
			adapter: "test-documents",
			requests: [ONE_REQUEST.requests[0], ONE_REQUEST.requests[0]],
		};

		await collector({ documents: { save: saveDocuments, findSince } }).collect(
			source
		);

		expect(findSince).toHaveBeenCalledTimes(1);
	});

	it("classes every document of an all-litigation source as litigation", async () => {
		const adapters = new Map<string, DocumentAdapter>([
			[
				"test-documents",
				{
					dimensions: ["social"],
					normalizeDocuments: () => [{ ...DOCUMENT, text: "Acme" }],
				},
			],
		]);

		await collector({ adapters }).collect({
			...ONE_REQUEST,
			adapter: "test-documents",
			allLitigation: true,
		});

		expect(saveDocuments).toHaveBeenCalledWith([
			expect.objectContaining({
				enrichment: expect.objectContaining({ eventTypes: ["litigation"] }),
			}),
		]);
	});

	it("stores no title, URL path or title fingerprint for a source that names persons, keeping a replay idempotent", async () => {
		const source = {
			...ONE_REQUEST,
			adapter: "test-documents",
			namesPersons: true,
		};
		const id = createHash("sha256")
			.update(JSON.stringify(["test-source", DOCUMENT.key]))
			.digest("hex");

		await collector().collect(source);
		await collector().collect(source);

		const [first, second] = saveDocuments.mock.calls.map((c: any[]) => c[0][0]);
		expect(first).toEqual(
			expect.objectContaining({
				title: "",
				url: "https://a.test",
				contentHash: id,
				id,
			})
		);
		expect(first.enrichment).not.toHaveProperty("titleHash");
		expect(second.id).toBe(first.id);
	});

	it("does not count, log or quarantine a request cut in flight", async () => {
		const instance = collector();
		for (let i = 0; i < 10; i++) {
			const controller = new AbortController();
			worker.mockImplementationOnce(async () => {
				controller.abort();
				throw new Error("AbortError from host");
			});
			await instance.collect(ONE_REQUEST, controller.signal);
		}

		await expect(counted()).resolves.toEqual({});
		expect(MOCK_LOGGER.error).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		// Ten cut cycles opened no quarantine.
		worker.mockResolvedValueOnce({ payload: true });
		await instance.collect(ONE_REQUEST);
		await expect(counted()).resolves.toEqual({ "test-source:success": 1 });
	});

	it.each([
		{ ratio: 0.5, down: false, pages: 2, closes: [50, 50] },
		// Exclusive `end_date` (checked 2026-12-20, #4652): shared page bounds lose no session.
		{ ratio: 0.5, down: false, pages: 2, closes: [50, 50], exclusive: true },
		{ ratio: 0.96, down: false, pages: 0, closes: [96, 100] },
		// A failed reread stores nothing: the series keeps its old scale, the next tick retries.
		{ ratio: 0.5, down: true, pages: 1, closes: [100, 100] },
		// Same when the window no longer shares a session with the stored closes.
		{
			ratio: 0.5,
			down: false,
			lost: "2025-06-02",
			gap: true,
			pages: 2,
			closes: [100, 100],
		},
	])(
		"keeps one price scale after a close restated by $ratio (history down: $down, lost: $lost, gap: $gap)",
		async ({ ratio, down, lost, gap, pages, closes, exclusive }) => {
			const stored = new Map<string, Signal>();
			const days = ["2024-01-02", "2025-06-02", "2026-11-02", "2026-11-03"];
			const recent = days.slice(2);
			let price = 100;
			const urls: string[] = [];
			const froms: number[] = [];
			normalize.mockImplementation((rows) => rows as Observation[]);
			const instance = collector({
				worker: async ({ url }: { url: string }) => {
					urls.push(url);
					const [, from, to] = /from=(.*)&to=(.*)/.exec(url) ?? [];
					if (from && down) {
						throw new Error("down");
					}
					const wanted = from
						? days.filter(
								(day) =>
									day >= from &&
									(exclusive ? day < (to as string) : day <= (to as string)) &&
									day !== lost
							)
						: recent;
					return wanted.map((day) => ({
						key: day,
						observedAt: Date.parse(`${day}T21:00:00Z`),
						payload: {
							metric: "close",
							value: Math.round(price),
							unit: "USD",
							period: { start: day, end: day },
						},
					}));
				},
				assets: new Map([["BTC", { id: "BTC" }]]),
				store: {
					save: async (signals: Signal[]) => {
						for (const row of signals) {
							stored.set(row.id, row);
						}
					},
					findForAsset: async ({ from }: { from: number }) => {
						froms.push(from);
						return [...stored.values()]
							.filter((row) => Date.parse(row.observedAt) >= from)
							.sort((a, b) => a.observedAt.localeCompare(b.observedAt));
					},
				},
			} as never);
			const source = {
				...ONE_REQUEST,
				restated: true,
				history: {
					url: "https://a.test/h?from={from}&to={to}",
					pageDays: 700,
				},
				requests: [{ ...SOURCE.requests[0], dimension: "market" }],
			} as Source;
			// History stored by earlier ticks.
			recent.splice(0, 2, ...(gap ? days.slice(0, 2) : days));
			await instance.collect(source);
			recent.splice(0, recent.length, ...days.slice(2));
			urls.length = 0;
			froms.length = 0;

			price = 100 * ratio;
			await instance.collect(source);

			expect(urls).toHaveLength(1 + pages);
			// Each page ends where the next one starts.
			const bounds = urls.map((u) => /from=(.*)&to=(.*)/.exec(u)?.slice(1));
			for (let i = 1; i + 1 < bounds.length; i++) {
				expect(bounds[i]?.[1]).toBe(bounds[i + 1]?.[0]);
			}
			// The whole history is read for a rewrite only.
			expect(froms.includes(0)).toBe(pages > 0);
			expect(sleep).toHaveBeenCalledTimes(pages);
			const values = [...stored.values()].map((row: any) => row.payload.value);
			expect([values.at(-1), values[0]]).toEqual(closes);
			expect(values[1]).toBe(values[0]);
			expect((await counted())["test-source:restatement_gap"]).toBe(
				gap ? 1 : undefined
			);
		}
	);

	it("puts the dates of the collection in place of the {date-N} placeholders", async () => {
		const url =
			"https://a.test/pageviews/daily/{date-8}/{date-1}?today={date-0}&day={date-1:iso}&y={year}";

		await collector().collect({
			...SOURCE,
			requests: [{ ...SOURCE.requests[0], url }],
		});

		expect(worker).toHaveBeenCalledWith(
			{
				...SOURCE.requests[0],
				url: "https://a.test/pageviews/daily/20261027/20261103?today=20261104&day=2026-11-03&y=2026",
			},
			"none",
			expect.anything(),
			undefined
		);
		// A {date-N} URL keeps no validators.
		expect(confirm).not.toHaveBeenCalled();
	});

	it("stamps an observation without release time with the collection time", async () => {
		const { observedAt: _, ...undated } = OBSERVATION;
		normalize.mockReturnValueOnce([undated]);

		await collector().collect(ONE_REQUEST);

		expect(save.mock.calls[0][0]).toMatchObject([
			{ observedAt: "2026-11-04T12:03:00.000Z" },
		]);
		expect(await gauge(SIGNAL_NEWEST_OBSERVED)).toEqual([]);
	});

	it.each([
		[
			"a payload the adapter refuses",
			() =>
				normalize.mockImplementationOnce(() => {
					throw new Error("format changed");
				}),
		],
		[
			"a payload outside the schema of its dimension",
			() =>
				normalize.mockReturnValueOnce([
					{ ...OBSERVATION, payload: { ...PAYLOAD, platform: undefined } },
				]),
		],
	])(
		"counts %s as an invalid payload and stores nothing of it",
		async (_label, arrange) => {
			arrange();

			await collector().collect(ONE_REQUEST);

			expect(save).not.toHaveBeenCalled();
			await expect(counted()).resolves.toEqual({
				"test-source:invalid_payload": 1,
			});
		}
	);

	it("starts every failure counter of a source at 0", async () => {
		zeroCollectionFailures([SOURCE]);

		expect(await counted()).toEqual({
			[`${SOURCE.id}:fetch_error`]: 0,
			[`${SOURCE.id}:invalid_payload`]: 0,
			[`${SOURCE.id}:restatement_gap`]: 0,
			[`${SOURCE.id}:store_error`]: 0,
			[`${SOURCE.id}:skipped_quarantine`]: 0,
		});
	});

	it("counts a 304 as a collection: no adapter, no store, fresh gauge", async () => {
		worker.mockResolvedValueOnce(NOT_MODIFIED);
		await collector().collect(ONE_REQUEST);
		expect(normalize).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		expect((await counted())[`${SOURCE.id}:not_modified`]).toBe(1);
		expect(await gauge(SIGNAL_LAST_SUCCESS)).toEqual([NOW / 1000]);
	});

	it("confirms the validators after the save only, not on a store error", async () => {
		save.mockRejectedValueOnce(new Error("mysql down"));
		await collector().collect(ONE_REQUEST);
		expect(confirm).not.toHaveBeenCalled();
		await expect(counted()).resolves.toEqual({ "test-source:store_error": 1 });
		await collector().collect(ONE_REQUEST);
		expect(confirm).toHaveBeenCalledTimes(1);
	});

	it("restores the last success saved beyond a stale stored row", async () => {
		const saved: Record<string, number>[] = [];
		const successStore = {
			load: async () => ({ other: 9000 }),
			save: async (v: Record<string, number>) => {
				saved.push(v);
			},
		};
		await collector({ successStore }).restore();
		await collector({ successStore }).collect(ONE_REQUEST);
		expect(saved.at(-1)).toEqual({ "test-source": clock });
		const newestBySource = async () =>
			new Map([["test-source", { ingestedAt: 5000, observedAt: null }]]);
		await restoreFreshness([SOURCE], { newestBySource } as any, NOW, {
			load: async () => ({ "test-source": 8000 }),
			save: async () => {},
		});
		expect(await gauge(SIGNAL_LAST_SUCCESS)).toEqual([8]);
	});

	it("restores the gauges from the store, the threshold from the cron", async () => {
		const newestBySource = async () =>
			new Map([["test-source", { ingestedAt: 5000, observedAt: 2000 }]]);
		const other = { ...SOURCE, id: "empty", schedule: "0 0 * * *" };
		await restoreFreshness([SOURCE, other], { newestBySource } as any, NOW);

		const values = async (g: typeof SIGNAL_LAST_SUCCESS) =>
			Object.fromEntries(
				(await g.get()).values.map((v) => [v.labels.source, v.value])
			);
		expect(await values(SIGNAL_LAST_SUCCESS)).toEqual({
			"test-source": 5,
			empty: NOW / 1000,
		});
		expect(await values(SIGNAL_NEWEST_OBSERVED)).toEqual({ "test-source": 2 });
		expect(await values(SIGNAL_SOURCE_MAX_AGE)).toEqual({
			"test-source": 900,
			empty: 259_200,
		});
	});
});

describe("quarantine of a failing source", () => {
	const HOUR = 3_600_000;
	const fail = (status = 500, retryAfter?: string) =>
		worker.mockRejectedValue(new HttpStatusError("HTTP", status, retryAfter));
	const quarantined = async () =>
		(await SIGNAL_SOURCE_QUARANTINED.get()).values[0]?.value;

	it("opens after 3 failed ticks, skips ticks, doubles on a failed trial and closes on success", async () => {
		const c = collector();
		fail();
		await ticks(c, 3, ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(3);
		expect(await quarantined()).toBe(1);

		clock += HOUR - 1;
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(3);
		expect((await counted())["test-source:skipped_quarantine"]).toBe(1);

		clock += 1;
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(4);
		clock += 2 * HOUR - 1;
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(4);

		clock += 1;
		worker.mockResolvedValue({ payload: true });
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(5);
		expect(await quarantined()).toBe(0);
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(6);
	});

	it.each([
		["Retry-After in seconds", 429, "7200", 2],
		[
			"Retry-After as an HTTP date",
			503,
			new Date(NOW + 5 * HOUR).toUTCString(),
			5,
		],
		["a refused key (403) at the first failure", 403, undefined, 24],
	])("honours %s", async (_label, status, retryAfter, hours) => {
		fail(status, retryAfter);
		const c = collector();
		await c.collect(ONE_REQUEST);
		clock += hours * HOUR - 1;
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(1);
		clock += 1;
		await c.collect(ONE_REQUEST);
		expect(worker).toHaveBeenCalledTimes(2);
	});

	it.each([
		["a timeout then a 429", new Error("timeout"), 429, "3600", 1],
		["a 404 then a 401", new HttpStatusError("HTTP", 404), 401, undefined, 24],
	])(
		"stops at the second request after %s and keeps the gravest",
		async (_label, first, status, retryAfter, hours) => {
			const [r] = SOURCE.requests;
			worker
				.mockRejectedValueOnce(first)
				.mockRejectedValueOnce(new HttpStatusError("HTTP", status, retryAfter));
			const c = collector();
			await c.collect({ ...SOURCE, requests: [r, r, r] });
			expect(worker).toHaveBeenCalledTimes(2);
			clock += hours * HOUR - 1;
			await c.collect(ONE_REQUEST);
			expect(worker).toHaveBeenCalledTimes(2);
			clock += 1;
			await c.collect(ONE_REQUEST);
			expect(worker).toHaveBeenCalledTimes(3);
		}
	);

	it("counts a 429 as rate_limited, not fetch_error, and still quarantines", async () => {
		const c = collector();
		fail(429, "60");
		await c.collect(ONE_REQUEST);
		const counts = await counted();
		expect(counts["test-source:rate_limited"]).toBe(1);
		expect(counts["test-source:fetch_error"]).toBeUndefined();
	});

	it("counts a 2xx with no content (HttpStatusError 202) as fetch_error and quarantines", async () => {
		const c = collector();
		fail(202);
		await c.collect(ONE_REQUEST);
		expect((await counted())["test-source:fetch_error"]).toBe(1);
		await ticks(c, 2, ONE_REQUEST);
		expect(await quarantined()).toBe(1);
	});

	it("counts a 404 as no fact, never a failure, when the source opts in, and stores the 200s", async () => {
		const c = collector();
		const optIn: Source = {
			...SOURCE,
			accessPolicy: { ...SOURCE.accessPolicy, notFoundIsEmpty: true },
		};
		for (let i = 0; i < 3; i++) {
			worker
				.mockRejectedValueOnce(new HttpStatusError("HTTP", 404))
				.mockResolvedValueOnce({ payload: true });
			await c.collect(optIn);
		}

		expect(save).toHaveBeenCalledTimes(3);
		expect(await quarantined()).toBe(0);
		expect((await counted())["test-source:not_found"]).toBe(3);
		fail(404);
		await ticks(c, 3, ONE_REQUEST);
		expect(await quarantined()).toBe(1);
	});
});

describe("scheduledSources", () => {
	const second = { ...SOURCE, id: "second" };
	const keyed = {
		...SOURCE,
		id: "first",
		accessPolicy: {
			...SOURCE.accessPolicy,
			auth: {
				type: "api_key",
				env: "SIGNAL_KEY_FRED",
				in: "header",
				name: "x-key",
			},
		},
	} as Source;

	const disabled = () =>
		SIGNAL_SOURCE_DISABLED.get().then((m) => JSON.stringify(m.values));

	it("skips a source without its key, flags it, and keeps the others", async () => {
		expect(scheduledSources([keyed, second], {})).toEqual([second]);
		expect(await disabled()).toContain(
			`"value":1,"labels":{"source":"first","reason":"missing_key"}`
		);
		expect(scheduledSources([keyed, second], { SIGNAL_KEY_FRED: "k" })).toEqual(
			[keyed, second]
		);
		expect(await disabled()).toContain(
			`"value":0,"labels":{"source":"first","reason":"missing_key"}`
		);
	});
});

it.each([
	["ops@example.org", "ops@example.org"],
	["", "(+https://github.com/docteur-turboss/trading-model)"],
])(
	"signalUserAgent(%j) names the client, then the contact",
	(email, contact) => {
		expect(signalUserAgent(email)).toBe(`automated news analysis ${contact}`);
	}
);
