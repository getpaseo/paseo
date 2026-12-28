import AsyncStorage from "@react-native-async-storage/async-storage";

export interface LocalProjectLinksStorage {
  read(): Promise<string | null>;
  update(change: (saved: string | null) => string): Promise<string>;
  subscribe?(onChange: () => void): void;
}

export function createLocalProjectLinksStorage(key: string): LocalProjectLinksStorage {
  return {
    read: () => AsyncStorage.getItem(key),
    update: async (change) => {
      const saved = change(await AsyncStorage.getItem(key));
      await AsyncStorage.setItem(key, saved);
      return saved;
    },
  };
}
