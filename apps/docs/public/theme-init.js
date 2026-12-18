// Applies the saved theme before first paint (external file so a strict CSP needs no 'unsafe-inline').
try { var t = localStorage.getItem('omega-docs-theme'); if (t === 'graphite' || t === 'paper') document.documentElement.setAttribute('data-theme', t); } catch (e) {}
