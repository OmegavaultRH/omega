// Apply stored theme/motion before first paint (no flash). Reads non-sensitive preferences only.
try {
  var s = JSON.parse(localStorage.getItem('omega.web.v1.settings') || '{}');
  if (s.theme === 'paper' || s.theme === 'graphite') document.documentElement.dataset.theme = s.theme;
  if (s.motion === 'reduced' || (s.motion !== 'full' && matchMedia('(prefers-reduced-motion: reduce)').matches)) document.documentElement.dataset.motion = 'off';
  // Omega Glass: low-end devices and "reduce transparency" get painted glass instead of live blur.
  var n = navigator, c = n.connection;
  if (s.transparency === 'reduced' || (s.transparency !== 'full' && ((n.hardwareConcurrency && n.hardwareConcurrency <= 4) || (n.deviceMemory && n.deviceMemory <= 4) || (c && c.saveData) || matchMedia('(prefers-reduced-transparency: reduce)').matches))) document.documentElement.dataset.glass = 'lite';
} catch (e) {}
// Zod without its JIT: its `new Function('')` probe is blocked by the CSP (no 'unsafe-eval') and reported as a
// violation on every load. Set before any module loads (zod reads globalThis.__zod_globalConfig).
try {
  (globalThis.__zod_globalConfig = globalThis.__zod_globalConfig || {}).jitless = true;
} catch (e) {}
