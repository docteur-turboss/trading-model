import { createServiceBusClient } from "@trading-model/messaging-client/create-message-manager";
import { ENV } from "../infrastructure/config/env";

export const busClient = createServiceBusClient(ENV);
