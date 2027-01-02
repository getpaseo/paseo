import { ClientContext } from "@agentclientprotocol/sdk";
import { vi } from "vitest";

export type ACPRequestInterceptor = (
  method: string,
  params: unknown,
  forward: () => Promise<unknown>,
) => Promise<unknown>;

export function interceptACPRequests(interceptor: ACPRequestInterceptor): void {
  const originalRequest = ClientContext.prototype.request;
  vi.spyOn(ClientContext.prototype, "request").mockImplementation(function (
    this: ClientContext,
    ...args: [string, unknown?, unknown?]
  ) {
    const [method, params] = args;
    return interceptor(method, params, () => Reflect.apply(originalRequest, this, args));
  } as typeof ClientContext.prototype.request);
}
