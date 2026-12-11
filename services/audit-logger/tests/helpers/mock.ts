import { jest } from "@jest/globals";

export const fn = () => jest.fn<(...args: any[]) => any>();
