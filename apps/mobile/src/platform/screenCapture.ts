/**
 * Prevent screenshots / screen recording on secret screens where the platform supports it (Android FLAG_SECURE;
 * iOS hides content in recordings and the app switcher where supported). No-op on web preview.
 */
import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as ScreenCapture from 'expo-screen-capture';

export function useSecretScreen(key: string) {
  useEffect(() => {
    if (Platform.OS === 'web') return;
    ScreenCapture.preventScreenCaptureAsync(key).catch(() => undefined);
    return () => {
      ScreenCapture.allowScreenCaptureAsync(key).catch(() => undefined);
    };
  }, [key]);
}
