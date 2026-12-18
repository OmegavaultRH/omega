/**
 * Every system-delivered URL (custom scheme or universal/app link) passes through the strict parser before
 * expo-router sees it, so no file route can be opened directly from outside (e.g. omega://wipe does nothing but
 * show "link rejected").
 */
import { redirectForSystemUrl } from '../src/lib/linkRouting';

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    return redirectForSystemUrl(path, { dev: __DEV__ });
  } catch {
    return '/link-rejected?reason=malformed';
  }
}
