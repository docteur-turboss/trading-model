import { z } from "zod";

/** Published by admin-interface so the audit chain records every action of the owner's interface (ADR-0100 §5). */
export enum AdminEvent {
	ActionRecorded = "admin.action.recorded",
}

export const ADMIN_EVENT_VALIDATORS = {
	[AdminEvent.ActionRecorded]: z.object({
		/** Stable across replays of one event. */
		eventId: z.string().min(1),
		/** Route of the action, e.g. `POST /api/kill-switch`. */
		action: z.string().min(1),
		params: z.record(z.string(), z.unknown()),
		/** Cloudflare Access identity that passed the guard. */
		actor: z.string().min(1),
		at: z.iso.datetime(),
		result: z.enum(["success", "failure"]),
		/** HTTP status of the answer. */
		status: z.number().int(),
	}),
};
