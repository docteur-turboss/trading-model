import type {
	IPAddress,
	ServiceId,
} from "@trading-model/primitives/primitives";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import AddressManager from "./address-manager";
import type { AddressManagerEnv } from "./config/address-manager-env";

/** Creates the address manager of a service with its lookup function. */
export function createServiceAddressManager(env: AddressManagerEnv) {
	const am = new AddressManager({
		dnsNameMap: env.DNS_NAME_MAP as Record<ServiceId, IPAddress> | undefined,
	});
	return {
		AddressManager: am,
		FIND_A_SERVICE: (serviceName: ServiceInstanceName) =>
			am.findService(serviceName),
	};
}
