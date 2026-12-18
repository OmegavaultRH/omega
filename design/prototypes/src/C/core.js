/* Direction C — THE PROOF MACHINE. Core = a unit lattice press.
   One printed cell = 0.1 ETH. Left bed: ordinary wallet (outlined cells). Centre: press channel
   (PULSE: hatched cells in transit, never inked until final). Right bed: protected vault (inked cells).
   ORBIT = index tabs cut into the top edge. Pointer = a transformation lens (square → round). */
(function () {
  var INK = '#0f0f0e', PAPER = '#f1efe8', MUTE = '#58554e', AMBER = '#e9a23b';
  function mount(host, opts) {
    opts = opts || {};
    var O = window.OMEGA, compact = !!opts.compact, ratio = opts.ratio || (compact ? 0.74 : 0.6);
    host.classList.add('ccore');
    var tabs = '';
    O.ORBIT.forEach(function (it, i) { tabs += '<button type="button" class="ctab" data-orbit="' + it.id + '"><span class="ctab-n">0' + (i + 1) + '</span><span class="ctab-l">' + it.label + '</span></button>'; });
    host.innerHTML = '<div class="ctabs" aria-label="Core destinations">' + tabs + '</div>' +
      '<div class="cbed"><canvas class="ccanvas" role="img"></canvas><button type="button" class="cvault-hit"><span class="sr-only">Vault bed: show proof</span></button></div>' +
      '<p class="ccap"><span class="ccap-k">■ = 0.1 ETH</span><span class="ccap-s"></span><span class="ccap-d">DEMO</span></p>';
    O.bindOrbit(host.querySelector('.ctabs'));
    var cv = host.querySelector('canvas'), ctx = cv.getContext('2d'), bed = host.querySelector('.cbed');
    var hit = host.querySelector('.cvault-hit');
    hit.addEventListener('click', function () { O.openOrbit('proof'); });
    var ptr = O.pointer(bed);
    var W = 0, H = 0, dpr = 1, L = null;
    var an = { flow: 1, ink: 1, hatch: 0, focusK: 0, focusKT: 0, last: null };

    function layout() {
      var r = bed.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.round(r.width);
      var pad0 = compact ? 12 : 18, c0 = (W - pad0 * 2) / 15.4;
      H = Math.round((compact ? 44 : 62) + c0 * 5.96 + pad0 + (compact ? 30 : 42));
      bed.style.height = H + 'px';
      cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px';
      var pad = compact ? 12 : 18, head = compact ? 44 : 62;
      var availH = H - head - pad - (compact ? 30 : 42);
      var c = Math.min(availH / 5.9, (W - pad * 2) / 15.4);
      var g = c * 0.24, step = c + g;
      var wbW = 4 * step - g, chW = step * 1.5, vbW = 6 * step - g;
      var total = wbW + chW + vbW + c * 1.2;
      var x0 = (W - total) / 2, y0 = head;
      L = { pad: pad, head: head, c: c, g: g, step: step,
        wb: { x: x0, y: y0, w: wbW, h: 5 * step - g, cols: 4 },
        ch: { x: x0 + wbW + c * 0.6, y: y0, w: chW, h: 5 * step - g },
        vb: { x: x0 + wbW + c * 1.2 + chW, y: y0, w: vbW, h: 5 * step - g, cols: 6 } };
      hit.style.left = (L.vb.x - 6) + 'px'; hit.style.top = (L.vb.y - (compact ? 40 : 54)) + 'px';
      hit.style.width = (L.vb.w + 12) + 'px'; hit.style.height = (L.vb.h + (compact ? 46 : 60)) + 'px';
      O.wake();
    }
    if (window.ResizeObserver) new ResizeObserver(layout).observe(bed); else window.addEventListener('resize', layout);
    // fonts may load after first layout
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { O.wake(); });

    function render(O, why) {
      var s = O.state;
      host.dataset.state = s.key;
      cv.setAttribute('aria-label', 'Omega Core press. ' + O.textRows().map(function (r) { return r[0] + ': ' + r[1]; }).join('. '));
      host.querySelector('.ccap-s').textContent = s.pending ? 'Hatched = in transit, not final' : s.final ? (compact ? 'Inked after finality' : 'Inked after finality · block ' + s.final.block) : s.risk ? (compact ? 'Amber = finding · 04' : 'Amber mark = finding, see 04 Security') : s.key === 'demo' ? 'Synthetic vault · no wallet' : 'Outlined = ordinary wallet';
      if (why === 'state' && s.final) { an.flow = 0; an.ink = 0; }
      if (!O.motion) { an.flow = 1; an.ink = 1; }
      an.focusKT = O.focus ? 1 : 0;
      if (O.focus) an.last = O.focus;
      if (!W) layout();
    }
    O.on(render);

    function rrect(x, y, w, h, rad) {
      rad = Math.max(0, Math.min(rad, w / 2, h / 2));
      ctx.beginPath(); ctx.moveTo(x + rad, y); ctx.arcTo(x + w, y, x + w, y + h, rad); ctx.arcTo(x + w, y + h, x, y + h, rad);
      ctx.arcTo(x, y + h, x, y, rad); ctx.arcTo(x, y, x + w, y, rad); ctx.closePath();
    }
    function cellPos(bedR, i) { var col = i % bedR.cols, row = Math.floor(i / bedR.cols); return [bedR.x + col * L.step, bedR.y + bedR.h - L.c - row * L.step]; }
    function lens(x, y) {
      if (!ptr.inside && Math.abs(ptr.x) < 0.01) return 0;
      var px = (ptr.x + 1) / 2 * W, py = (ptr.y + 1) / 2 * H;
      var d = Math.hypot(x + L.c / 2 - px, y + L.c / 2 - py);
      return Math.max(0, 1 - d / (L.c * 3.2));
    }
    function hatch(x, y, w, h, off, color) {
      ctx.save(); rrect(x, y, w, h, 0); ctx.clip(); ctx.strokeStyle = color; ctx.lineWidth = 1.2;
      ctx.beginPath(); var sp = Math.max(4, L.c / 4.5);
      for (var k = -h - sp * 2 + (off % sp); k < w + h; k += sp) { ctx.moveTo(x + k, y + h); ctx.lineTo(x + k + h, y); }
      ctx.stroke(); ctx.restore();
    }
    function cell(x, y, mode, frac, morph) {
      var c = L.c, rad = morph * c / 2, sc = 1 - morph * 0.12, cx = x + c / 2, cy = y + c / 2, s2 = c * sc;
      var X = cx - s2 / 2, Y = cy - s2 / 2, Wd = s2 * (frac || 1);
      if (mode === 'ink') { ctx.fillStyle = INK; rrect(X, Y, Wd, s2, rad); ctx.fill(); }
      else if (mode === 'out') { ctx.strokeStyle = INK; ctx.lineWidth = 1.3; rrect(X + .65, Y + .65, Wd - 1.3, s2 - 1.3, rad); ctx.stroke(); }
      else if (mode === 'hatch') { ctx.strokeStyle = INK; ctx.lineWidth = 1.3; rrect(X + .65, Y + .65, s2 - 1.3, s2 - 1.3, rad); ctx.stroke(); hatch(X, Y, s2, s2, an.hatch, INK); }
      else if (mode === 'ghost') { ctx.strokeStyle = 'rgba(15,15,14,.28)'; ctx.setLineDash([2, 3]); ctx.lineWidth = 1; rrect(X + .5, Y + .5, s2 - 1, s2 - 1, rad); ctx.stroke(); ctx.setLineDash([]); }
      else if (mode === 'shield') { ctx.fillStyle = INK; ctx.beginPath(); ctx.arc(cx, cy, s2 / 2, 0, 7); ctx.fill(); ctx.fillStyle = PAPER; ctx.beginPath(); ctx.arc(cx, cy, s2 / 5, 0, 7); ctx.fill(); }
    }
    function label(x, y, k, n, u, align) {
      ctx.textAlign = align || 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = MUTE; ctx.font = '600 ' + (compact ? 9.5 : 10.5) + 'px Menlo, "SF Mono", monospace';
      ctx.fillText(k, x, y - (compact ? 24 : 34));
      ctx.fillStyle = INK; ctx.font = (compact ? 22 : 34) + 'px "DIN Condensed","Avenir Next Condensed","Arial Narrow",sans-serif';
      ctx.fillText(n, x, y - 4);
      if (u) { var w = ctx.measureText(n).width; ctx.font = '600 ' + (compact ? 9 : 10) + 'px Menlo, monospace'; ctx.fillStyle = MUTE; ctx.fillText(u, align === 'right' ? x + 4 : x + w + 5, y - 5); }
    }
    function reg(x, y, r, col) { ctx.strokeStyle = col; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.moveTo(x - r * 1.6, y); ctx.lineTo(x + r * 1.6, y); ctx.moveTo(x, y - r * 1.6); ctx.lineTo(x, y + r * 1.6); ctx.stroke(); }

    O.animate(function (t, motion) {
      if (!W || !L) return false;
      var more = ptr.step(0.14), s = O.state;
      if (an.flow < 1) { an.flow = motion ? Math.min(1, an.flow + 0.016) : 1; more = true; }
      else if (an.ink < 1) { an.ink = motion ? Math.min(1, an.ink + 0.03) : 1; more = true; }
      an.focusK += (an.focusKT - an.focusK) * (motion ? 0.12 : 1); if (Math.abs(an.focusKT - an.focusK) > 0.003) more = true;
      var amb = false;
      if (s.pending && motion) { an.hatch += 1; amb = true; }
      if (ptr.inside && motion) more = true;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = PAPER; ctx.fillRect(0, 0, W, H);
      // generative background lattice: registration crosses displaced by the pointer lens
      ctx.strokeStyle = 'rgba(15,15,14,.16)'; ctx.lineWidth = 1;
      ctx.beginPath();
      var sp = compact ? 16 : 20, px = (ptr.x + 1) / 2 * W, py = (ptr.y + 1) / 2 * H;
      for (var gx = sp / 2; gx < W; gx += sp) for (var gy = sp / 2; gy < H; gy += sp) {
        var dx = gx - px, dy = gy - py, d = Math.hypot(dx, dy), k = ptr.inside ? Math.max(0, 1 - d / 140) : 0;
        var ox = d ? dx / d * k * 6 : 0, oy = d ? dy / d * k * 6 : 0, a = 2 + k * 2;
        ctx.moveTo(gx + ox - a, gy + oy); ctx.lineTo(gx + ox + a, gy + oy); ctx.moveTo(gx + ox, gy + oy - a); ctx.lineTo(gx + ox, gy + oy + a);
      }
      ctx.stroke();
      var wb = L.wb, vb = L.vb, ch = L.ch, c = L.c;
      // bed frames
      ctx.strokeStyle = INK; ctx.lineWidth = 1;
      ctx.setLineDash([1, 3]); ctx.strokeRect(wb.x - 6.5, wb.y - 6.5, wb.w + 13, wb.h + 13); ctx.setLineDash([]);
      ctx.lineWidth = s.vault ? 2.2 : 1.2; if (!s.vault) ctx.setLineDash([5, 4]); ctx.strokeRect(vb.x - 7, vb.y - 7, vb.w + 14, vb.h + 14); ctx.setLineDash([]);
      // press channel: rails + roller
      ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(ch.x, ch.y - 8); ctx.lineTo(ch.x, ch.y + ch.h + 8); ctx.moveTo(ch.x + ch.w, ch.y - 8); ctx.lineTo(ch.x + ch.w, ch.y + ch.h + 8); ctx.stroke();
      ctx.font = '600 ' + (compact ? 8.5 : 9.5) + 'px Menlo, monospace'; ctx.fillStyle = MUTE; ctx.textAlign = 'center';
      if (!(s.pending && compact)) { ctx.save(); ctx.translate(s.pending ? ch.x - 10 : ch.x + ch.w / 2, ch.y + ch.h / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(s.pending ? 'IN TRANSIT · NOT FINAL' : 'PRESS · IDLE', 0, 3); ctx.restore(); }
      // focus transformations
      var fk = an.focusK, foc = O.focus || an.last;
      // wallet bed
      if (s.wallet) {
        var wn = s.wallet.n * 10, wf = Math.floor(wn);
        for (var i = 0; i < 16; i++) {
          var p = cellPos(wb, i);
          if (i < wf) cell(p[0], p[1], 'out', 1, motion ? lens(p[0], p[1]) : 0);
          else if (i === wf && wn - wf > 0.01) cell(p[0], p[1], 'out', wn - wf, 0);
          else cell(p[0], p[1], 'ghost', 1, 0);
        }
        label(wb.x - 6, wb.y - 8, 'WALLET · ORDINARY', s.wallet.eth, 'ETH');
        if (foc === 'protect' && fk > 0.01) { // arrows: what could move into the vault
          ctx.strokeStyle = 'rgba(15,15,14,' + fk + ')'; ctx.lineWidth = 1.4; ctx.beginPath();
          var ay = wb.y + wb.h + 16, ax = wb.x + wb.w - 4; ctx.moveTo(wb.x, ay); ctx.lineTo(vb.x - 10, ay); ctx.moveTo(vb.x - 16, ay - 5); ctx.lineTo(vb.x - 10, ay); ctx.lineTo(vb.x - 16, ay + 5); ctx.stroke();
        }
        if (foc === 'security' && fk > 0.01) { // scan line passes over the wallet bed
          var sy = wb.y + ((performance.now() / 18) % (wb.h + 10)); if (motion) amb = true; else sy = wb.y + wb.h / 2;
          ctx.strokeStyle = 'rgba(15,15,14,' + 0.6 * fk + ')'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(wb.x - 10, sy); ctx.lineTo(wb.x + wb.w + 10, sy); ctx.stroke();
        }
      } else {
        for (var j = 0; j < 16; j++) { var q = cellPos(wb, j); cell(q[0], q[1], 'ghost', 1, 0); }
        label(wb.x - 6, wb.y - 8, 'WALLET', 'NOT CONNECTED', '');
      }
      // vault bed
      if (s.vault) {
        var vn = Math.round(s.vault.n * 10), base = s.final ? vn - Math.round(s.final.n * 10) : vn;
        for (var v = 0; v < 30; v++) {
          var r = cellPos(vb, v), m = motion ? lens(r[0], r[1]) : 0;
          if (foc === 'privacy' && fk > 0.01 && v < base) { if (fk > 0.5) cell(r[0], r[1], 'shield', 1, 0); else cell(r[0], r[1], 'ink', 1, fk * 2); continue; }
          if (v < base) cell(r[0], r[1], 'ink', 1, m);
          else if (s.final && v < vn) {
            if (an.flow >= 1) { if (an.ink >= 1) cell(r[0], r[1], 'ink', 1, m); else { cell(r[0], r[1], 'hatch', 1, 0); ctx.globalAlpha = an.ink; cell(r[0], r[1], 'ink', 1, 0); ctx.globalAlpha = 1; } }
          }
          else cell(r[0], r[1], 'ghost', 1, 0);
          if (foc === 'activity' && fk > 0.01 && s.final && v >= base && v < vn) { ctx.strokeStyle = 'rgba(15,15,14,' + fk + ')'; ctx.lineWidth = 1.2; ctx.strokeRect(r[0] - 3.5, r[1] - 3.5, c + 7, c + 7); }
        }
        label(vb.x - 7, vb.y - 8, s.key === 'demo' ? 'DEMO VAULT · PROTECTED' : 'VAULT · PROTECTED', s.vault.eth, 'ETH');
        // closure: a single press bar travels over the inked cells once, then rests (restrained)
        if (s.final && an.flow >= 1 && an.ink < 1) { var by = vb.y - 7 + (vb.h + 14) * an.ink; ctx.fillStyle = INK; ctx.fillRect(vb.x - 12, by - 1.5, vb.w + 24, 3); }
      } else {
        for (var e = 0; e < 30; e++) { var z = cellPos(vb, e); cell(z[0], z[1], 'ghost', 1, 0); }
        label(vb.x - 7, vb.y - 8, 'VAULT', 'NONE YET', '');
      }
      // pending cells in the channel (hatched), or final cells travelling into the vault
      var pc = s.pending ? Math.round(s.pending.n * 10) : (s.final && an.flow < 1 ? Math.round(s.final.n * 10) : 0);
      for (var n = 0; n < pc; n++) {
        var sx = ch.x + (ch.w - c) / 2, syy = ch.y + ch.h - c - n * L.step;
        if (s.final) { var dst = cellPos(vb, Math.round(s.vault.n * 10) - pc + n), f = ease(an.flow); sx += (dst[0] - sx) * f; syy += (dst[1] - syy) * f; }
        cell(sx, syy, 'hatch', 1, 0);
      }
      if (s.pending && !compact) { ctx.textAlign = 'left'; ctx.font = '600 10px Menlo, monospace'; ctx.fillStyle = INK; ctx.fillText('+' + s.pending.eth + ' ETH', ch.x - 2, ch.y + ch.h + 26); }
      // final stamp — printed in ink, small, no colour
      if (s.final && an.ink >= 1 && !compact) {
        ctx.save(); ctx.translate(vb.x + vb.w - 4, vb.y + vb.h + 26); ctx.textAlign = 'right'; ctx.font = '700 10.5px Menlo, monospace'; ctx.fillStyle = INK;
        ctx.fillText('FINAL · BLOCK ' + s.final.block, 0, 0); ctx.restore();
      }
      // risk: amber registration mark on the wallet bed, linked to tab 04
      if (s.risk) {
        ctx.strokeStyle = AMBER; ctx.lineWidth = 3; ctx.strokeRect(wb.x - 6.5, wb.y - 6.5, wb.w + 13, wb.h + 13);
        var rx = wb.x + wb.w + 2, ry = wb.y - 4;
        ctx.fillStyle = AMBER; ctx.beginPath(); ctx.arc(rx, ry, compact ? 11 : 13, 0, 7); ctx.fill();
        reg(rx, ry, compact ? 11 : 13, INK);
        ctx.fillStyle = INK; ctx.font = '700 ' + (compact ? 9 : 10) + 'px Menlo, monospace'; ctx.textAlign = 'left';
        var tx = wb.x - 6, ty = wb.y + wb.h + (compact ? 22 : 28), label2 = compact ? 'USDC APPROVAL · UNLIMITED' : '04 · UNLIMITED USDC APPROVAL · REVIEW';
        var tw = ctx.measureText(label2).width;
        ctx.fillStyle = AMBER; ctx.fillRect(tx, ty - (compact ? 11 : 12), tw + 12, compact ? 16 : 18);
        ctx.fillStyle = INK; ctx.fillText(label2, tx + 6, ty + 1);
      }
      if (s.key === 'demo') { // overprint
        ctx.save(); ctx.translate(vb.x + vb.w / 2, vb.y + vb.h / 2); ctx.rotate(-0.12); ctx.strokeStyle = PAPER; ctx.lineWidth = 6;
        ctx.font = (compact ? 34 : 56) + 'px "DIN Condensed","Avenir Next Condensed",sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.strokeText('DEMO', 0, 2); ctx.fillStyle = PAPER; ctx.fillText('DEMO', 0, 2);
        ctx.lineWidth = 1.5; ctx.strokeStyle = INK; ctx.strokeText('DEMO', 0, 2); ctx.restore();
      }
      return more || (amb ? 'ambient' : false);
    });
    return { host: host };
  }
  function ease(t) { return t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  window.OmegaCoreC = { mount: mount };
})();
