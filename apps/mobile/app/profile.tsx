import { Redirect } from 'expo-router';

/** Old route (deep links `omega://open/profile`): Settings now. */
export default function ProfileRedirect() {
  return <Redirect href="/settings" />;
}
