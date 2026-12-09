import type { InstanceId, IPAddress, Port, ServiceId } from "./primitives";

export interface ServiceIdentity {
	serviceName: ServiceId;
	instanceId: InstanceId;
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
