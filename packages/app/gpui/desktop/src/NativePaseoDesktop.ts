import { TurboModuleRegistry, type TurboModule } from "react-native";
export interface Spec extends TurboModule {
  sqlite(sql: string, params: string): string;
  hostname(): string;
  locale(): string;
  timezone(): string;
  sha256(text: string): string;
  randomBytes(length: number): Array<number>;
  setStartupWindowChrome(json: string): boolean;
  deflateRaw(input: ArrayBuffer): Promise<ArrayBuffer>;
  inflateRaw(input: ArrayBuffer, maxOutputBytes: number): Promise<ArrayBuffer>;
}
export default TurboModuleRegistry.getEnforcing<Spec>("PaseoDesktop");
