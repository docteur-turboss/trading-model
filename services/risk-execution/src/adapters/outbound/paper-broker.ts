import type {
	BrokerAccount,
	BrokerOrderRequest,
	BrokerOrderView,
	BrokerPort,
	StatePort,
} from "../../domain/ports";
import { SEEN_HORIZON_MS } from "../../domain/state";

interface Ledger {
	cash: number;
	startedAt: number;
	fees: number;
	positions: Record<string, number>;
	orders: Record<
		string,
		// `at`: time of the last status change.
		BrokerOrderView & { side: "buy" | "sell"; symbol: string; at: number }
	>;
}

/**
 * Simulated broker (ADR-0064 §6): an internal paper ledger, no exchange, no key.
 * Fills at the reference price moved against the order by `slippageBps`, with
 * `feeBps` of fee; a limit that is not marketable is cancelled at once (no matching engine would ever fill it).
 * Final orders leave the ledger SEEN_HORIZON_MS after their last status change.
 * shortcut: fills are all-or-nothing, partial fills come with a real adapter.
 */
export class PaperBroker implements BrokerPort {
	private _ledger: Promise<Ledger> | null = null;
	private _saved: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly _store: StatePort<Ledger>,
		private readonly _capital: number,
		private readonly _feeBps: number,
		private readonly _slippageBps: number,
		private readonly _now: () => number = Date.now
	) {}

	// The promise, not the ledger: two first calls must share one loaded object.
	private _load(): Promise<Ledger> {
		this._ledger ??= this._store
			.load()
			.then(async (ledger) => {
				if (ledger?.startedAt !== undefined) {
					return ledger;
				}
				// A new ledger, or one written before `startedAt` and `fees`: written now so a restart keeps this start.
				const loaded = {
					startedAt: this._now(),
					fees: 0,
					...(ledger ?? { cash: this._capital, positions: {}, orders: {} }),
				};
				await this._save(loaded);
				return loaded;
			})
			.catch((error: unknown) => {
				// A failed load is not kept: the next call reads the store again.
				this._ledger = null;
				throw error;
			});
		return this._ledger;
	}

	/** Drops the old final orders (their effect stays in `cash` and `positions`), then writes. */
	private async _save(ledger: Ledger): Promise<void> {
		const now = this._now();
		for (const [id, order] of Object.entries(ledger.orders)) {
			if (order.status !== "open" && order.at < now - SEEN_HORIZON_MS) {
				delete ledger.orders[id];
			}
		}
		// One write at a time: a call that timed out must not let an older registry be renamed last.
		const save = this._saved.then(() => this._store.save(ledger));
		// biome-ignore lint/plugin: the caller awaits `save` and gets the error; the queue only keeps going
		this._saved = save.catch(() => undefined);
		await save;
	}

	async submit(order: BrokerOrderRequest): Promise<BrokerOrderView> {
		const ledger = await this._load();
		const existing = ledger.orders[order.clientOrderId];
		if (existing) {
			return existing;
		}
		const sign = order.side === "buy" ? 1 : -1;
		const fillPrice =
			order.referencePrice * (1 + (sign * this._slippageBps) / 10_000);
		const marketable =
			order.limitPrice === undefined ||
			sign * (order.limitPrice - fillPrice) >= 0;
		const view = {
			clientOrderId: order.clientOrderId,
			// cancelled, not rejected: a rejection counts toward the `rejects` kill switch
			status: "cancelled" as BrokerOrderView["status"],
			filledQty: 0,
			quoteQty: 0,
			fee: 0,
			side: order.side,
			symbol: order.symbol,
			at: this._now(),
		};
		if (marketable) {
			const notional = order.quantity * fillPrice;
			Object.assign(view, {
				status: "filled",
				filledQty: order.quantity,
				quoteQty: notional,
				fee: (notional * this._feeBps) / 10_000,
			});
			ledger.cash += -sign * notional - view.fee;
			ledger.fees += view.fee;
			ledger.positions[order.symbol] =
				(ledger.positions[order.symbol] ?? 0) + sign * order.quantity;
		}
		ledger.orders[order.clientOrderId] = view;
		try {
			await this._save(ledger);
		} catch (error) {
			// Not written: undo this fill only, a concurrent call may have changed the ledger.
			if (marketable) {
				ledger.cash += sign * view.quoteQty + view.fee;
				ledger.fees -= view.fee;
				ledger.positions[order.symbol] -= sign * order.quantity;
			}
			delete ledger.orders[order.clientOrderId];
			throw error;
		}
		return view;
	}

	async query(id: string): Promise<BrokerOrderView | null> {
		return (await this._load()).orders[id] ?? null;
	}

	async cancel(id: string): Promise<BrokerOrderView | null> {
		const ledger = await this._load();
		const order = ledger.orders[id];
		if (order?.status === "open") {
			order.status = "cancelled";
			order.at = this._now();
			await this._save(ledger);
		}
		return order ?? null;
	}

	async account(): Promise<BrokerAccount> {
		const ledger = await this._load();
		return {
			cash: ledger.cash,
			startedAt: ledger.startedAt,
			fees: ledger.fees,
			positions: { ...ledger.positions },
			openOrders: Object.values(ledger.orders)
				.filter((order) => order.status === "open")
				.map((order) => order.clientOrderId),
		};
	}

	/** The simulator has no exchange: every instrument is in trading status. */
	haltedSymbols(): Promise<string[]> {
		return Promise.resolve([]);
	}
}
