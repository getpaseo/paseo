import type { DeviceKeyStorage } from "@/devices/device-key-store";

/** Device key storage that lives as long as the test, with its entries open to inspection. */
export function inMemoryDeviceKeyStorage() {
  const items = new Map<string, string>();
  const storage: DeviceKeyStorage = {
    async getItem(key) {
      return items.get(key) ?? null;
    },
    async setItem(key, value) {
      items.set(key, value);
    },
    async removeItem(key) {
      items.delete(key);
    },
  };
  return { items, storage };
}
