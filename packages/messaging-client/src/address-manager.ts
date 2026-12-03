import {
	type IPAddress,
	Port,
	type ServiceId,
} from "@trading-model/primitives/primitives";
import type { HostPort } from "@trading-model/primitives/service-identity";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { normalizeServiceName } from "@trading-model/runtime-http/spiffe";

/** Every service listens on HTTPS port 3000 behind its DNS name (compose service, K8s Service). */
const SERVICE_PORT = Port.of(3000);

/** Address manager facade: where the other services are. */
export default class AddressManager {
	private readonly _dnsNameMap: Partial<Record<ServiceId, IPAddress>>;

	constructor(config: { dnsNameMap?: Record<ServiceId, IPAddress> }) {
		this._dnsNameMap = config.dnsNameMap ?? {};
	}

	/**
	 * The service's DNS name (ADR-0072): the platform spreads the connections
	 * over ready pods, no registry is asked. `DNS_NAME_MAP` overrides a name outside
	 * Docker and Kubernetes.
	 */
	findService(serviceName: ServiceInstanceName): Promise<HostPort> {
		const host =
			this._dnsNameMap[serviceName as string as ServiceId] ??
			normalizeServiceName(serviceName);
		return Promise.resolve({ host: host as IPAddress, port: SERVICE_PORT });
	}
}
