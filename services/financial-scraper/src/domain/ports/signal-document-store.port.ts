/** A document behind a text signal (ADR-0084): no body, no party or author name. */
export interface SignalDocument {
	/** sha256 of source and feed item id or URL. */
	id: string;
	sourceId: string;
	url: string;
	title: string;
	/** ISO date, null when the feed gives none. */
	publishedAt: string | null;
	/** sha256 of the document content. */
	contentHash: string;
	language: string | null;
}

/** Document persistence (MySQL `signal_documents`, migration 014). */
export interface SignalDocumentStorePort {
	/** Stores the documents; one already stored (same id) is left as it was, so a replayed feed changes nothing. */
	save(documents: readonly SignalDocument[]): Promise<void>;
}
