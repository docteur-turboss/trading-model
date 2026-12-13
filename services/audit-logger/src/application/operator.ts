// Same format as the gateway key names: the actor stays 5 years in the audit chain (ADR-0059).
export const OPERATOR = /^[A-Za-z0-9_-]{1,64}$/;

// The refused value is not echoed: it may be an e-mail or a real name.
export const OPERATOR_REFUSED =
	"<operator> must be a pseudonym matching [A-Za-z0-9_-]{1,64}";
