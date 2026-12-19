import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
} from "@getpaseo/client";

export const DEVICE_KEYPAIR_STORAGE_KEY = "@paseo:device-keypair-v1";

export interface DeviceKeyStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface AppDeviceKeyStoreDeps {
  storage: DeviceKeyStorage;
  storageKey?: string;
}

export function createAppDeviceKeyStore(deps: AppDeviceKeyStoreDeps): DeviceKeyStore {
  const storageKey = deps.storageKey ?? DEVICE_KEYPAIR_STORAGE_KEY;
  let cached: DeviceKeypair | null = null;
  let inFlight: Promise<DeviceKeypair> | null = null;

  return {
    async getOrCreateKeypair(): Promise<DeviceKeypair> {
      if (cached) {
        return cached;
      }
      if (inFlight) {
        return inFlight;
      }

      inFlight = (async () => {
        const raw = await deps.storage.getItem(storageKey);
        if (raw !== null) {
          const parsed = parseDeviceKeypairJson(raw);
          if (parsed) {
            cached = parsed;
            return parsed;
          }
          await deps.storage.removeItem(storageKey).catch(() => {});
        }

        const created = generateDeviceKeypair();
        await deps.storage.setItem(storageKey, serializeDeviceKeypairJson(created));
        cached = created;
        return created;
      })();

      try {
        return await inFlight;
      } finally {
        inFlight = null;
      }
    },
  };
}

const defaultDeviceKeyStore = createAppDeviceKeyStore({ storage: AsyncStorage });

export function getAppDeviceKeyStore(): DeviceKeyStore {
  return defaultDeviceKeyStore;
}
