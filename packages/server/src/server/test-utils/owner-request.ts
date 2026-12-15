import { Agent } from "undici";
import { ownerEndpoint } from "../owner-endpoint.js";
export function ownerRequest(home: string): RequestInit {
  const dispatcher = new Agent({ socketPath: ownerEndpoint(home) });
  return { dispatcher } as RequestInit;
}
