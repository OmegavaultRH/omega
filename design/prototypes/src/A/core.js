/* Direction A — THE INVISIBLE ARCHITECTURE. Core = layered optical disc.
   Layers (outside → in): calibrated bezel (ORBIT index), translucent wallet layer (ordinary),
   transit track (PULSE: pending / settlement closure), opaque vault disc (protected CORE). */
(function () {
  var NS = 'http://www.w3.org/2000/svg';
  var R = { bezel: 204, wallet: 170, track: 138, vault: 112, orbit: 238 };
  var ANG = { protect: -90, privacy: -18, activity: 54, security: 126, proof: 198 };
  function pt(r, a) { a = a * Math.PI / 180; return [r * Math.cos(a), r * Math.sin(a)]; }
  function arc(r, a0, a1, ccw) {
    var p0 = pt(r, a0), p1 = pt(r, a1), large = Math.abs(a1 - a0) % 360 > 180 ? 1 : 0;
    return 'M' + p0[0].toFixed(2) + ' ' + p0[1].toFixed(2) + 'A' + r + ' ' + r + ' 0 ' + large + ' ' + (ccw ? 0 : 1) + ' ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2);
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

  function mount(host, opts) {
    opts = opts || {};
    var O = window.OMEGA, compact = !!opts.compact, uid = 'a' + Math.random().toString(36).slice(2, 7);
    host.classList.add('acore');
    var ticks = '';
    for (var i = 0; i < 120; i++) {
      var a = i * 3, major = i % 10 === 0, mid = i % 5 === 0;
      var p0 = pt(R.bezel - (major ? 12 : mid ? 8 : 5), a), p1 = pt(R.bezel, a);
      ticks += '<line x1="' + p0[0].toFixed(1) + '" y1="' + p0[1].toFixed(1) + '" x2="' + p1[0].toFixed(1) + '" y2="' + p1[1].toFixed(1) + '" class="tk' + (major ? ' tk-M' : '') + '"/>';
    }
    // engraved concentric rings inside the vault (seen when the lens opens for PROOF)
    var engr = '';
    for (var k = 20; k < R.vault; k += 9) engr += '<circle r="' + k + '" class="engr"/>';
    host.innerHTML =
      '<svg class="acore-svg" viewBox="-260 -260 520 520" role="img" aria-labelledby="' + uid + 't">' +
      '<title id="' + uid + 't">Omega Core</title>' +
      '<defs>' +
      '<radialGradient id="' + uid + 'v" cx="0" cy="0" r="1" gradientUnits="objectBoundingBox" fx=".38" fy=".3"><stop offset="0" stop-color="#3a3d40"/><stop offset=".55" stop-color="#1f2123"/><stop offset="1" stop-color="#151617"/></radialGradient>' +
      '<radialGradient id="' + uid + 'h" cx=".35" cy=".25" r=".6"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>' +
      '<linearGradient id="' + uid + 'w" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#cfd3d6" stop-opacity=".13"/><stop offset=".5" stop-color="#cfd3d6" stop-opacity=".045"/><stop offset="1" stop-color="#cfd3d6" stop-opacity=".11"/></linearGradient>' +
      '<linearGradient id="' + uid + 'm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4b4f53"/><stop offset=".35" stop-color="#232527"/><stop offset=".62" stop-color="#3b3e41"/><stop offset="1" stop-color="#161718"/></linearGradient>' +
      '<filter id="' + uid + 'f" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="9"/></filter>' +
      '<pattern id="' + uid + 'x" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="5" stroke="#f2f1ec" stroke-width="1.6"/></pattern>' +
      '<path id="' + uid + 'pw" d="' + arc(R.wallet - 16, 200, 340) + '"/>' +
      '<path id="' + uid + 'pt" d="' + arc(R.track + 21, 158, 22, true) + '"/>' +
      '</defs>' +
      '<g class="l-bench"><circle r="250" class="bench"/><line x1="-258" y1="0" x2="-214" y2="0" class="bench"/><line x1="214" y1="0" x2="258" y2="0" class="bench"/></g>' +
      '<circle r="' + (R.bezel - 4) + '" class="ring" stroke="url(#' + uid + 'm)"/>' +
      '<g class="l-bezel"><circle r="' + R.bezel + '" class="bz"/>' + ticks + '<path class="idx" d="M0 -' + (R.bezel + 10) + 'l-5 -9h10z"/></g>' +
      '<g class="l-risk"></g>' +
      '<g class="l-wallet"><circle r="' + R.wallet + '" class="wl" fill="url(#' + uid + 'w)"/><circle r="' + (R.wallet - 4) + '" class="wl2"/><text class="wl-t"><textPath href="#' + uid + 'pw" startOffset="50%" text-anchor="middle"></textPath></text></g>' +
      '<g class="l-track"><circle r="' + R.track + '" class="trk"/><path class="pend"/><path class="close"/><g class="stages"></g><text class="trk-t"><textPath href="#' + uid + 'pt" startOffset="50%" text-anchor="middle"></textPath></text></g>' +
      '<line class="beam" x1="0" y1="0" x2="0" y2="0"/>' +
      '<circle class="vshadow" r="' + R.vault + '" filter="url(#' + uid + 'f)"/>' +
      '<g class="l-vault"><circle r="' + R.vault + '" class="vd" fill="url(#' + uid + 'v)"/><g class="engrs">' + engr + '</g><circle r="' + R.vault + '" class="vh" fill="url(#' + uid + 'h)"/><circle r="' + (R.vault - 0.5) + '" class="vrim"/>' +
      '<g class="vtext"></g></g>' +
      (compact ? '' : '<g class="callouts"><path class="co" d="M' + pt(R.vault, -135).map(function (v) { return v.toFixed(1); }).join(' ') + 'L-200 -200H-252"/><text class="co-t" x="-252" y="-206">L1 · VAULT</text><text class="co-s" x="-252" y="-190">opaque · protected</text>' +
        '<path class="co" d="M0 ' + R.wallet + 'V' + (R.bezel + 26) + '"/><text class="co-t" x="6" y="' + (R.bezel + 40) + '">L2 · WALLET</text><text class="co-s" x="6" y="' + (R.bezel + 55) + '">translucent · ordinary</text></g>') +
      '<g class="l-pulse"><circle r="' + R.vault + '" class="pl"/></g>' +
      '</svg>' +
      '<button type="button" class="acore-hit" aria-describedby="' + uid + 'd"><span class="sr-only">Core: show proof</span></button>' +
      '<p class="sr-only" id="' + uid + 'd"></p>' +
      '<div class="acore-orbit" aria-label="Core destinations"></div>';
    var svg = host.querySelector('svg');
    var g = function (s) { return svg.querySelector(s); };
    var orbitEl = host.querySelector('.acore-orbit');
    O.ORBIT.forEach(function (it) {
      var p = pt(R.orbit, ANG[it.id]);
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'aorb'; b.dataset.orbit = it.id;
      b.style.left = (50 + p[0] / 5.2) + '%'; b.style.top = (50 + p[1] / 5.2) + '%';
      b.dataset.side = p[0] < -20 ? 'l' : p[0] > 20 ? 'r' : 'c';
      b.innerHTML = '<span class="aorb-dot" aria-hidden="true"></span><span class="aorb-text"><span class="aorb-l">' + it.label + '</span>' + (compact ? '' : '<span class="aorb-h"></span>') + '</span>';
      orbitEl.appendChild(b);
    });
    O.bindOrbit(orbitEl);
    host.querySelector('.acore-hit').addEventListener('click', function () { O.openOrbit('proof'); });

    var ptr = O.pointer(host);
    var anim = { bez: 0, bezT: 0, open: 0, openT: 0, close: 1, march: 0, pulse: 1 };

    function render(O, why) {
      var s = O.state;
      host.dataset.state = s.key;
      host.querySelector('#' + uid + 'd').textContent = O.textRows().map(function (r) { return r[0] + ': ' + r[1]; }).join('. ');
      svg.querySelector('title').textContent = 'Omega Core. ' + s.label + '. ' + (s.vault ? 'Protected ' + s.vault.eth + ' ETH. ' : 'No vault. ') + (s.wallet ? 'Wallet ' + s.wallet.eth + ' ETH.' : 'Wallet not connected.') + ' Demo data.';
      // wallet layer
      var wl = g('.wl'); wl.classList.toggle('is-empty', !s.wallet);
      g('.wl-t textPath').textContent = s.wallet ? 'ORDINARY WALLET · ' + s.wallet.eth + ' ETH · ' + s.wallet.usdc + ' USDC' : 'WALLET · NOT CONNECTED';
      // vault disc text
      var vt = '';
      if (s.vault) {
        vt += '<text y="-44" class="v-k">' + (s.key === 'demo' ? 'DEMO VAULT' : compact ? 'PROTECTED' : 'PROTECTED · ' + esc(s.account.toUpperCase())) + '</text>';
        vt += '<text y="14" class="v-n">' + s.vault.eth + '</text>';
        vt += '<text y="40" class="v-u">ETH</text>';
        vt += '<text y="66" class="v-s">+ ' + s.vault.usdc + ' USDC</text>';
        vt += '<text y="88" class="v-d">DEMO</text>';
      } else {
        vt += '<text y="-8" class="v-k">NO VAULT</text><text y="20" class="v-e">Nothing here</text><text y="40" class="v-e">is protected yet</text>';
      }
      g('.vtext').innerHTML = vt;
      g('.vd').classList.toggle('is-empty', !s.vault);
      g('.vshadow').style.display = s.vault ? '' : 'none';
      g('.l-vault').classList.toggle('is-empty', !s.vault);
      // track: pending arc (hollow, dashed, neutral) / closure (accent hairline after finality)
      var pend = g('.pend'), close = g('.close'), tt = g('.trk-t textPath');
      pend.setAttribute('d', ''); close.setAttribute('d', ''); tt.textContent = '';
      g('.stages').innerHTML = '';
      if (s.pending) {
        var frac = s.pending.n / (s.vault.n + s.pending.n);
        pend.setAttribute('d', arc(R.track, 90 - frac * 180, 90 + frac * 180));
        if (!compact) tt.textContent = '+' + s.pending.eth + ' ETH · ' + s.pending.stages[s.pending.stage].toUpperCase() + ' · NOT FINAL';
        var st = '';
        s.pending.stages.forEach(function (name, i) {
          var p = pt(R.track, 90 - frac * 180 - 12 - (3 - i) * 8);
          st += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="3.2" class="stg' + (i <= s.pending.stage ? ' on' : '') + '"/>';
        });
        g('.stages').innerHTML = st;
      }
      if (s.final) {
        close.setAttribute('d', arc(R.track, 90, 449.99));
        if (!compact) tt.textContent = 'SETTLED · +' + s.final.eth + ' ETH · BLOCK ' + s.final.block;
        if (why === 'state') anim.close = 0; // closure plays once, only on entering the final state
      }
      // risk: localized notch on the bezel at the Security destination + leader
      var rk = '';
      if (s.risk) {
        var a = ANG[s.risk.orbit];
        rk += '<path class="rk-notch" d="' + arc(R.bezel - 6, a - 9, a + 9) + '"/>';
        var q0 = pt(R.wallet + 2, a), q1 = pt(R.bezel + 18, a);
        rk += '<line class="rk-lead" x1="' + q0[0].toFixed(1) + '" y1="' + q0[1].toFixed(1) + '" x2="' + q1[0].toFixed(1) + '" y2="' + q1[1].toFixed(1) + '"/>';
        var q2 = pt(R.wallet - 8, a);
        rk += '<g transform="translate(' + q2[0].toFixed(1) + ' ' + q2[1].toFixed(1) + ')"><rect x="-9" y="-9" width="18" height="18" transform="rotate(45)" class="rk-m"/><text y="4.5" class="rk-t">!</text></g>';
      }
      g('.l-risk').innerHTML = rk;
      // orbit hints
      host.querySelectorAll('.aorb').forEach(function (b) {
        var h = b.querySelector('.aorb-h'); var it = O.orbitItem(b.dataset.orbit);
        if (h) h.textContent = it.hint[s.key];
        b.setAttribute('aria-label', it.label + ': ' + it.hint[s.key]);
      });
      anim.bezT = O.focus ? ANG[O.focus] + 90 : 0;
      anim.openT = O.open === 'proof' ? 1 : 0;
      if (why === 'pulse') anim.pulse = 0;
      if (!O.motion) { anim.bez = anim.bezT; anim.open = anim.openT; anim.close = 1; anim.pulse = 1; }
    }
    O.on(render);

    O.animate(function (t, motion) {
      var more = ptr.step(0.09);
      var d = anim.bezT - anim.bez; if (d > 180) anim.bez += 360; if (d < -180) anim.bez -= 360;
      anim.bez += (anim.bezT - anim.bez) * (motion ? 0.14 : 1); if (Math.abs(anim.bezT - anim.bez) > 0.05) more = true;
      anim.open += (anim.openT - anim.open) * (motion ? 0.16 : 1); if (Math.abs(anim.openT - anim.open) > 0.003) more = true;
      if (anim.close < 1) { anim.close = motion ? Math.min(1, anim.close + 0.012) : 1; more = true; }
      if (anim.pulse < 1) { anim.pulse = motion ? Math.min(1, anim.pulse + 0.022) : 1; more = true; }
      var x = ptr.x, y = ptr.y;
      g('.l-bezel').setAttribute('transform', 'rotate(' + anim.bez.toFixed(2) + ')');
      g('.l-wallet').setAttribute('transform', 'translate(' + (x * 5).toFixed(2) + ' ' + (y * 5).toFixed(2) + ')');
      g('.l-track').setAttribute('transform', 'translate(' + (x * 9).toFixed(2) + ' ' + (y * 9).toFixed(2) + ')');
      g('.l-vault').setAttribute('transform', 'translate(' + (x * 14).toFixed(2) + ' ' + (y * 14).toFixed(2) + ')');
      g('.vshadow').setAttribute('transform', 'translate(' + (x * 4 + 6).toFixed(2) + ' ' + (y * 4 + 12).toFixed(2) + ')');
      var hl = g('.vh'); hl.setAttribute('transform', 'translate(' + (x * 22).toFixed(1) + ' ' + (y * 22).toFixed(1) + ')');
      // PROOF: the opaque lens opens and the engraved settlement rings become visible
      g('.vd').style.opacity = (1 - anim.open * 0.78).toFixed(3);
      g('.engrs').style.opacity = (anim.open * 0.9).toFixed(3);
      // closure (final): accent hairline draws once around the track, then rests
      var c = g('.close'), L = 2 * Math.PI * R.track;
      c.style.strokeDasharray = L.toFixed(1); c.style.strokeDashoffset = (L * (1 - easeInOut(anim.close))).toFixed(1);
      // pending: dashes march slowly (transit, not success)
      var amb = false;
      if (O.state.pending && motion) { anim.march = (anim.march - 1.4) % 1000; g('.pend').style.strokeDashoffset = anim.march.toFixed(2); amb = true; }
      // focus beam to the focused destination
      var beam = g('.beam');
      if (O.focus) { var bp = pt(R.bezel - 14, ANG[O.focus]); beam.setAttribute('x2', bp[0].toFixed(1)); beam.setAttribute('y2', bp[1].toFixed(1)); beam.style.opacity = 1; }
      else beam.style.opacity = 0;
      var pl = g('.pl'); pl.setAttribute('r', (R.vault + anim.pulse * 70).toFixed(1)); pl.style.opacity = ((1 - anim.pulse) * 0.7).toFixed(3);
      return more || (amb ? 'ambient' : false);
    });
    return { host: host };
  }
  function easeInOut(t) { return t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  window.OmegaCoreA = { mount: mount };
})();
