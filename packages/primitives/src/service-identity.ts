import type { InstanceId, IPAddress, Port, ServiceId } from "./primitives";

export interface ServiceIdentity {
	serviceName: ServiceId;
	instanceId: InstanceId;
}

export namespace ServiceIdentity {
	export function toKey(identity: ServiceIdentity): string {
		return `${identity.serviceName}:${identity.instanceId}`;
	}
}

export interface HostPort {
	host: IPAddress;
	port: Port;
}

export namespace HostPort {
	export function toAddress(hp: HostPort): string {
		return `${hp.host}:${hp.port}`;
	}
}
