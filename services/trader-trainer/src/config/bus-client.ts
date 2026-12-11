import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ENV } from "../infrastructure/config/env";

export const busClient = createServiceBusClient(ENV);
