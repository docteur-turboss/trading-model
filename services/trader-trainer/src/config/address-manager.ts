import { createServiceAddressManager } from "@trading-model/messaging-client/create-service-address-manager";
import { ENV } from "../infrastructure/config/env";

export const { FIND_A_SERVICE } = createServiceAddressManager(ENV);
