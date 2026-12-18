/** Haptics for LOCAL interaction only (taps, selection). Never used to signal success before chain finality. */
import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';

let enabled = true;
export function setHapticsEnabled(v: boolean) {
  enabled = v;
}
export function tap() {
  if (!enabled || Platform.OS === 'web') return;
  Haptics.selectionAsync().catch(() => undefined);
}
/** Only called by the job tracker when a job reaches `finalized` (observed on chain). */
export function finalityTick() {
  if (!enabled || Platform.OS === 'web') return;
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
}
