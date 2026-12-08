import type { BrandedString } from "./branded-utils";
import { createStringBrand } from "./branded-utils";

export type Topic = BrandedString<"Topic">;
export const Topic = createStringBrand("Topic");
export type CorrelationId = BrandedString<"CorrelationId">;
export const CorrelationId = createStringBrand("CorrelationId");
export type MessageId = BrandedString<"MessageId">;
export const MessageId = createStringBrand("MessageId");
