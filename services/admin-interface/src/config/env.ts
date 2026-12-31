import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";

export const ENV = validateEnv(BaseEnvSchema);
