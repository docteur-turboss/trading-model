import type { TradingSymbol } from "../market-data-types";
import type { BestAgentSummary } from "../training-state";

/** Identity of an artifact already stored. */
export interface StoredModelRef {
	version: string;
	sha256: string;
	/** ADR-0030 verdict of its manifest; false without one (ADR-0069). */
	admissible: boolean;
	/** Effective Sharpe threshold of the verdict, attempt penalty included. */
	minSharpe?: number;
	/** `analyst`: a class-predicting analyst `analyst.<symbol>`; `sector`: its manager `sector.<assetType>.<sector>` (ADR-0076 §7); absent: an asset model. */
	role?: "analyst" | "sector" | "allocator" | "encoder";
}

/** Publishes the best trained model (implemented over the message bus). */
export interface ModelPublisherPort {
	publish(
		symbol: TradingSymbol,
		summary: BestAgentSummary,
		stored: StoredModelRef
	): Promise<void>;
}
