import type { DocumentRecord } from "./signal-source.port";

/** A document behind a text signal (ADR-0084): no body, no party or author name. */
interface SignalDocument extends Omit<DocumentRecord, "key"> {
	/** sha256 of source and feed item id or URL. */
	id: string;
	sourceId: string;
}

/** Document persistence (MySQL `signal_documents`, migration 014). */
export interface SignalDocumentStorePort {
	/** Stores the documents; one already stored (same id) is left as it was, so a replayed feed changes nothing. */
	save(documents: readonly SignalDocument[]): Promise<void>;
}
