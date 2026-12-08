import type { BrandedString } from "./branded-utils";
import { createStringBrand } from "./branded-utils";

export type ClientIdentity = BrandedString<"ClientIdentity">;
export const ClientIdentity = createStringBrand("ClientIdentity");
