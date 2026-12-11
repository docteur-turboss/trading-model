import { createServiceBusClient } from "@trading-model/messaging-client/create-message-manager";
import { ENV } from "./env";

export const busClient = createServiceBusClient(ENV);
