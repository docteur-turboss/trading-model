export enum HttpMethod {
	Get = "GET",
	Post = "POST",
	Put = "PUT",
	Patch = "PATCH",
	Delete = "DELETE",
	Head = "HEAD",
	Options = "OPTIONS",
}

/** A cryptographic signature string (HMAC-SHA256 hex or base64). */
export type Signature = string & { readonly brand: "Signature" };
