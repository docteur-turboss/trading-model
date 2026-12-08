import { jest } from "@jest/globals";

// The Service DNS name, no registry (ADR-0072); trader-trainer does not resolve.
export const dnsMock = () => ({
	lookup: jest
		.fn<(...args: any[]) => any>()
		.mockImplementation((name: string) =>
			name === "trader-trainer"
				? Promise.reject(new Error("getaddrinfo ENOTFOUND trader-trainer"))
				: Promise.resolve({ address: "10.0.1.5", family: 4 })
		),
});
