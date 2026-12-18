import { Redirect } from 'expo-router';

/** Old route (deep links `omega://open/explore`): everything lives under More now. */
export default function ExploreRedirect() {
  return <Redirect href="/more" />;
}
