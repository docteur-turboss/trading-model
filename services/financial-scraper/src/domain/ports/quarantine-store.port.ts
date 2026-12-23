import { getLogger } from "@trading-model/contracts/logger-registry";

/** Where the open deadlines (epoch ms per source) outlive the process. */
export interface QuarantineStore {
	load(): Promise<Record<string, number>>;
	save(until: Record<string, number>): Promise<void>;
}

/**
 * Store of the deadlines as JSON in one text value. A failed read throws; an
 * unreadable value is logged and read as empty, so the next `save` rewrites it.
 */
export function jsonQuarantineStore(value: {
	get(): Promise<string | undefined>;
	set(value: string): Promise<void>;
}): QuarantineStore {
	return {
		load: async () => {
			const text = (await value.get()) ?? "{}";
			try {
				return JSON.parse(text);
			} catch (error) {
				getLogger().error("Source quarantine unreadable, ignored", { error });
				return {};
			}
		},
		save: (until) => value.set(JSON.stringify(until)),
	};
}

/** What the Binance source asks of its quarantine (built in config/container.ts). */
export interface SourceBan {
	isOpen(key: string): boolean;
	fail(key: string, minDelayMs: number): void;
	clear(key: string): void;
	restore(): Promise<void>;
}
