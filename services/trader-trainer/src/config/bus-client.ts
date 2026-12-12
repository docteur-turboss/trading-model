import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ENV } from "./env";

export const busClient = createServiceBusClient(ENV);
