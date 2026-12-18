/** Biometric capability probe. The toggle is shown only when hardware exists AND is enrolled. */
import { Platform } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';

export interface BiometricStatus {
  available: boolean;
  label: string;
  reason?: string;
}

export async function biometricStatus(): Promise<BiometricStatus> {
  if (Platform.OS === 'web') return { available: false, label: 'Not available', reason: 'Web preview has no biometric hardware.' };
  try {
    const hw = await LocalAuthentication.hasHardwareAsync();
    if (!hw) return { available: false, label: 'Not available', reason: 'This device has no biometric hardware.' };
    const enrolled = await LocalAuthentication.isEnrolledAsync();
    if (!enrolled) return { available: false, label: 'Not set up', reason: 'No face or fingerprint is enrolled in system settings.' };
    const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
    const label = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION) ? 'Face' : types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT) ? 'Fingerprint' : 'Biometrics';
    return { available: true, label };
  } catch {
    return { available: false, label: 'Unknown', reason: 'Could not query biometric hardware.' };
  }
}

export async function confirmWithBiometrics(prompt: string): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  const r = await LocalAuthentication.authenticateAsync({ promptMessage: prompt, disableDeviceFallback: false, cancelLabel: 'Cancel' });
  return r.success;
}
