import type { CountedDocument } from "../aggregates";
import type { enrich } from "../enrichment";
import type { DocumentRecord } from "./signal-source.port";

/** A document behind a text signal (ADR-0084): no body, no party or author name. */
interface SignalDocument extends Omit<DocumentRecord, "key" | "text"> {
	/** sha256 of source and feed item id or URL. */
	id: string;
	sourceId: string;
	/** Result of `ENRICHER` on the title and description, read in memory. */
	enrichment: ReturnType<typeof enrich> &
		Pick<CountedDocument, "titleHash" | "reliability">;
}

/** Document persistence (MySQL `signal_documents`, migration 014). */
export interface SignalDocumentStorePort {
	/** Stores the documents; one already stored (same id) is left as it was, so a replayed feed changes nothing. */
	save(documents: readonly SignalDocument[]): Promise<void>;
	/** Documents first seen at or after `since`, oldest first. */
	findSince(since: number): Promise<CountedDocument[]>;
}
