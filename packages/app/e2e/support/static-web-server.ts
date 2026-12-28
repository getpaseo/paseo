import { startStaticWebServer as startStaticWebServerImpl } from "./static-web-server.mjs";

export interface StaticWebServer {
  port: number;
  close(): Promise<void>;
}

export function startStaticWebServer(distDir: string): Promise<StaticWebServer> {
  return startStaticWebServerImpl(distDir);
}
