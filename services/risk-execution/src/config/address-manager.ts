import { createServiceAddressManager } from "@trading-model/messaging-client/create-service-address-manager";
import { ENV } from "../infrastructure/config/env";

// No registration with discovery-server: no reader of the registry is left (ADR-0072).
export const { FIND_A_SERVICE } = createServiceAddressManager(ENV);
