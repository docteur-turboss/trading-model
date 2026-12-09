export type HttpStatusCode = number & { readonly brand: "HttpStatusCode" };

export const HTTP_STATUS = {
	OK: 200 as HttpStatusCode,
	CREATED: 201 as HttpStatusCode,
	NO_CONTENT: 204 as HttpStatusCode,
	BAD_REQUEST: 400 as HttpStatusCode,
	UNAUTHORIZED: 401 as HttpStatusCode,
	FORBIDDEN: 403 as HttpStatusCode,
	NOT_FOUND: 404 as HttpStatusCode,
	INTERNAL_SERVER_ERROR: 500 as HttpStatusCode,
	BAD_GATEWAY: 502 as HttpStatusCode,
	SERVICE_UNAVAILABLE: 503 as HttpStatusCode,
	GATEWAY_TIMEOUT: 504 as HttpStatusCode,
} as const;
