/**
 * Release manifest gate, used by the packaging scripts (build.mjs for release zips, package-firefox.mjs): a package
 * whose manifest is a dev build (version_name contains "dev") or grants access to localhost / 127.0.0.1 (host or
 * optional host permissions, externally_connectable) is refused.
 */
const LOCAL = /(^|[/.:@])(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i;

/** @param {Record<string, any>} manifest @returns {string[]} problems (empty = releasable) */
export function releaseManifestProblems(manifest) {
  const problems = [];
  const vn = manifest?.version_name;
  if (typeof vn === 'string' && /dev/i.test(vn)) problems.push(`version_name "${vn}" is a dev build`);
  if (typeof manifest?.version === 'string' && /dev/i.test(manifest.version)) problems.push(`version "${manifest.version}" is a dev build`);
  const lists = {
    host_permissions: manifest?.host_permissions,
    optional_host_permissions: manifest?.optional_host_permissions,
    'externally_connectable.matches': manifest?.externally_connectable?.matches,
  };
  for (const [key, list] of Object.entries(lists)) {
    if (!Array.isArray(list)) continue;
    for (const p of list) if (typeof p === 'string' && LOCAL.test(p)) problems.push(`${key} includes ${p}`);
  }
  return problems;
}

/** Throws when the manifest is not releasable. */
export function assertReleaseManifest(manifest, what = 'package') {
  const problems = releaseManifestProblems(manifest);
  if (problems.length) throw new Error(`[omega/extension] refusing to ${what}: ${problems.join('; ')}`);
}
