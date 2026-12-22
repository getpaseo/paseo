import Constants from "expo-constants";
import { Platform } from "react-native";
import {
  resolveNativeClientIdentity,
  type AppClientIdentity,
  type NativePlatformConstantsInput,
} from "./client-info-parsers";

export function resolveAppClientIdentity(): AppClientIdentity {
  return resolveNativeClientIdentity({
    os: Platform.OS,
    version: Platform.Version,
    constants: Platform.constants as NativePlatformConstantsInput | undefined,
    deviceName: Constants.deviceName,
  });
}
