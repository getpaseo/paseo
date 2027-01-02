import { ClientContext } from "@agentclientprotocol/sdk";
import { vi } from "vitest";

export interface ACPRequestInterceptorInput {
  method: string;
  params: unknown;
  forward: () => Promise<unknown>;
}

export type ACPRequestInterceptor = (input: ACPRequestInterceptorInput) => Promise<unknown>;

export function interceptACPRequests(interceptor: ACPRequestInterceptor): void {
  const originalRequest = ClientContext.prototype.request;
  vi.spyOn(ClientContext.prototype, "request").mockImplementation(function (
    this: ClientContext,
    ...args: [string, unknown?, unknown?]
  ) {
    const [method, params] = args;
    return interceptor({
      method,
      params,
      forward: () => Reflect.apply(originalRequest, this, args),
    });
  } as typeof ClientContext.prototype.request);
}
