import { beforeEach, describe, expect, it } from "@jest/globals";

import { createMessageHandler } from "../../../src/adapters/inbound/subscription/audit-subscriber";
import { fn } from "../../helpers/mock";

describe("AuditSubscriber", () => {
	const mockRepo = { insert: fn() };
	const handler = createMessageHandler(mockRepo as never, 90) as (
		message: unknown
	) => Promise<void>;
	const inserted = () => mockRepo.insert.mock.calls[0][0] as any;

	beforeEach(() => {
		mockRepo.insert.mockReset();
	});

	describe("message handling", () => {
		it("should reject a message without messageId and write nothing", async () => {
			await expect(handler({ metadata: { topic: "t" } })).rejects.toThrow(
				"no messageId"
			);
			expect(mockRepo.insert).not.toHaveBeenCalled();
		});

		it("should record a delivered message", async () => {
			const message = {
				metadata: {
					topic: "order.created",
					eventType: "OrderCreated",
					messageId: "msg-123",
					correlationId: "corr-456",
					emittedAt: "2024-06-01T12:00:00Z",
					publisher: {
						serviceName: "order-service",
						instanceId: "instance-1",
					},
				},
				payload: { orderId: "ord-1" },
				context: { deliveryAttempt: 1 },
			};

			await handler(message);

			expect(mockRepo.insert).toHaveBeenCalledWith(
				expect.objectContaining({
					ttl: expect.any(Date),
					dataHash: expect.any(String),
					metadata: expect.objectContaining({
						topic: "order.created",
						eventType: "OrderCreated",
						publisher: "order-service",
						instanceId: "instance-1",
						messageId: "msg-123",
						correlationId: "corr-456",
					}),
					payload: { orderId: "ord-1" },
				})
			);
		});

		it("should default a missing publisher to unknown", async () => {
			await handler({ metadata: { topic: "t", messageId: "m-1" } });

			expect(inserted().metadata).toMatchObject({
				eventType: "t",
				publisher: "unknown",
				instanceId: "unknown",
			});
		});

		it.each([undefined, "abc"])(
			"should use the current date when emittedAt is %s",
			async (emittedAt) => {
				const before = Date.now();

				await handler({
					metadata: { topic: "t", messageId: "m-1", emittedAt },
				});

				expect(inserted().receivedAt.getTime()).toBeGreaterThanOrEqual(before);
			}
		);

		it.each([1717243200000, "2024-06-01T12:00:00Z"])(
			"should keep a valid emittedAt (%s)",
			async (emittedAt) => {
				await handler({
					metadata: { topic: "t", messageId: "m-1", emittedAt },
				});

				expect(inserted().receivedAt).toEqual(new Date(1717243200000));
			}
		);
	});
});
