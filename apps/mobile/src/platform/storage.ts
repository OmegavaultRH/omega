/** Non-sensitive app state (prefs, mode, activity jobs) in the app sandbox via AsyncStorage. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { KV } from '../lib/kv';

export const appKV: KV = {
  getItem: (k) => AsyncStorage.getItem(k),
  setItem: (k, v) => AsyncStorage.setItem(k, v),
  removeItem: (k) => AsyncStorage.removeItem(k),
};
