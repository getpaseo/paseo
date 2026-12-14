declare module "proxy-addr" {
  import type { IncomingMessage } from "node:http";

  export default function proxyAddress(
    request: IncomingMessage,
    trust: (address: string, index: number) => boolean,
  ): string;
}
