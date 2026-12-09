import { type IPAddress, Port } from "@trading-model/primitives/primitives";
import type { HostPort } from "@trading-model/primitives/service-identity";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { normalizeServiceName } from "@trading-model/runtime-http/spiffe";
import type { AddressManagerEnv } from "./config/address-manager-env";

/** Every service listens on HTTPS port 3000 behind its DNS name (compose service, K8s Service). */
const SERVICE_PORT = Port.of(3000);

/**
 * The lookup of the other services by their DNS name (ADR-0072): the platform
 * spreads the connections over ready pods, no registry is asked. `DNS_NAME_MAP`
 * overrides a name outside Docker and Kubernetes.
 */
export function createServiceAddressManager({
	DNS_NAME_MAP = {},
}: AddressManagerEnv) {
	return {
		FIND_A_SERVICE: (serviceName: ServiceInstanceName): Promise<HostPort> => {
			const host =
				DNS_NAME_MAP[serviceName] ?? normalizeServiceName(serviceName);
			return Promise.resolve({ host: host as IPAddress, port: SERVICE_PORT });
		},
	};
}
