// Sets the theme before first paint (an external file: the CSP allows no inline script). Dark is the default; a saved
// choice ("paper" or "graphite", from the toggle in the header) wins. Kept in sync with src/lib/theme.tsx.
(function () {
  var t = null;
  try { t = localStorage.getItem('omega.site.theme'); } catch (e) { /* private mode */ }
  var light = t === 'paper';
  var d = document.documentElement;
  d.setAttribute('data-theme', light ? 'paper' : 'graphite');
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', light ? '#f3f4f7' : '#0a0b0d');
})();
