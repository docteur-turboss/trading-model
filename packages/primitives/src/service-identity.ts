import type { InstanceId, ServiceId } from "./primitives";

export interface ServiceIdentity {
	serviceName: ServiceId;
	instanceId: InstanceId;
}
