// Documented pseudonym form (op-01): the actor stays 5 years in the audit chain (ADR-0059).
export const OPERATOR = /^op-[0-9]{2,4}$/;

// The refused value is not echoed: it may be an e-mail or a real name.
export const OPERATOR_REFUSED =
	"<operator> must be a pseudonym matching op-[0-9]{2,4}";
