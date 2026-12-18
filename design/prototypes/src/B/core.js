/* Direction B — THE PRIVATE WORLD. Core = an architectural plan.
   The vault is the one room with solid (poché) walls; ORBIT destinations are the rooms around it;
   the ordinary wallet is the open, unwalled courtyard outside. PULSE = doors, thresholds, routes.
   PROOF = the drawing's title block / annotation. */
(function () {
  // plan units: x -200..200, y -190..210
  var ROOMS = {
    privacy: { x: -68, y: -168, w: 136, h: 94, door: [0, -74, 'h'] },
    protect: { x: -184, y: -168, w: 116, h: 148, door: [-68, -60, 'v'] },
    activity: { x: 68, y: -168, w: 116, h: 148, door: [68, -60, 'v'] },
    proof: { x: -184, y: -8, w: 116, h: 104, door: [-68, 50, 'v'] },
    security: { x: 68, y: -8, w: 116, h: 104, door: [68, 50, 'v'] }
  };
  var V = { x: -56, y: -62, w: 112, h: 146, t: 9 }; // vault room (corridor of 12 units around it)
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
  function r(x) { return Math.round(x * 10) / 10; }

  function mount(host, opts) {
    opts = opts || {};
    var O = window.OMEGA, compact = !!opts.compact, uid = 'b' + Math.random().toString(36).slice(2, 7);
    host.classList.add('bcore');
    var rooms = '', doors = '';
    Object.keys(ROOMS).forEach(function (id) {
      var m = ROOMS[id];
      rooms += '<rect class="room" data-room="' + id + '" x="' + m.x + '" y="' + m.y + '" width="' + m.w + '" height="' + m.h + '"/>';
      var d = m.door;
      doors += d[2] === 'v' ? '<line class="dgap" x1="' + d[0] + '" y1="' + (d[1] - 11) + '" x2="' + d[0] + '" y2="' + (d[1] + 11) + '"/>' : '<line class="dgap" x1="' + (d[0] - 11) + '" y1="' + d[1] + '" x2="' + (d[0] + 11) + '" y2="' + d[1] + '"/>';
    });
    // vault walls (poché) as a thick outlined rect with a door gap on the south side
    var vx = V.x, vy = V.y, vw = V.w, vh = V.h, t = V.t, gap = 34;
    function wr(x, y, w, h) { return '<rect class="poche" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '"/>'; }
    var half = (vw - gap) / 2;
    var walls = wr(vx, vy, vw, t) + wr(vx, vy, t, vh) + wr(vx + vw - t, vy, t, vh) + wr(vx, vy + vh - t, half, t) + wr(vx + vw - half, vy + vh - t, half, t);
    // courtyard outline (wallet) — open, dotted, no walls
    var court = '<path class="court" d="M-184 120 H184 V204 H-184 Z"/>';
    var grid = '';
    for (var gx = -180; gx <= 180; gx += 20) grid += '<line x1="' + gx + '" y1="-186" x2="' + gx + '" y2="206" class="gr"/>';
    for (var gy = -180; gy <= 200; gy += 20) grid += '<line x1="-196" y1="' + gy + '" x2="196" y2="' + gy + '" class="gr"/>';
    host.innerHTML =
      '<svg class="bcore-svg" viewBox="-200 -190 400 400" role="img" aria-labelledby="' + uid + 't">' +
      '<title id="' + uid + 't">Omega Core plan</title>' +
      '<defs><pattern id="' + uid + 'h" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="hatch"/></pattern>' +
      '<pattern id="' + uid + 'r" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><line x1="0" y1="0" x2="0" y2="5" class="hatch-r"/></pattern></defs>' +
      '<g class="l-grid">' + grid + '</g>' +
      '<g class="l-plan">' +
      '<g class="l-court">' + court + '</g>' +
      '<g class="l-shadow"></g>' +
      '<g class="l-rooms">' + rooms + doors + '</g>' +
      '<path class="route" d=""/>' +
      '<g class="l-vault"><rect class="vfloor" x="' + (vx + t) + '" y="' + (vy + t) + '" width="' + (vw - 2 * t) + '" height="' + (vh - 2 * t) + '"/><g class="vwalls">' + walls + '</g><rect class="vghost" x="' + vx + '" y="' + vy + '" width="' + vw + '" height="' + vh + '"/></g>' +
      '<g class="l-door"><line class="leaf"/><path class="swing"/></g>' +
      '<g class="l-parcel"><rect class="parcel" x="-9" y="-9" width="18" height="18"/></g>' +
      '<g class="l-labels"></g>' +
      '<g class="l-risk"></g>' +
      '</g>' +
      '</svg>' +
      '<p class="sr-only" id="' + uid + 'd"></p>' +
      '<div class="bcore-orbit" aria-label="Core destinations"></div>' +
      '<button type="button" class="bcore-vault"><span class="sr-only">Vault room: show proof</span></button>';
    var svg = host.querySelector('svg');
    var g = function (s) { return svg.querySelector(s); };
    var orbitEl = host.querySelector('.bcore-orbit');
    function pctX(x) { return ((x + 200) / 400 * 100) + '%'; }
    function pctY(y) { return ((y + 190) / 400 * 100) + '%'; }
    O.ORBIT.forEach(function (it) {
      var m = ROOMS[it.id];
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'borb'; b.dataset.orbit = it.id;
      b.style.left = pctX(m.x); b.style.top = pctY(m.y); b.style.width = (m.w / 4) + '%'; b.style.height = (m.h / 4) + '%';
      b.innerHTML = '<span class="borb-n">' + ('0' + (O.ORBIT.indexOf(it) + 1)) + '</span><span class="borb-l">' + it.label + '</span>' + (compact ? '' : '<span class="borb-h"></span>');
      orbitEl.appendChild(b);
    });
    O.bindOrbit(orbitEl);
    var vb = host.querySelector('.bcore-vault');
    vb.style.left = pctX(V.x); vb.style.top = pctY(V.y); vb.style.width = (V.w / 4) + '%'; vb.style.height = (V.h / 4) + '%';
    vb.addEventListener('click', function () { O.openOrbit('proof'); });

    var ptr = O.pointer(host);
    var an = { door: 0, doorT: 0, parcel: 0, parcelT: 0, route: 0, routeT: 0, shade: 0 };
    // door hinge on the east side of the vault's south opening
    var hx = gap / 2, hy = vy + vh - t / 2, leafL = gap;

    function render(O, why) {
      var s = O.state;
      host.dataset.state = s.key;
      host.querySelector('#' + uid + 'd').textContent = O.textRows().map(function (x) { return x[0] + ': ' + x[1]; }).join('. ');
      svg.querySelector('title').textContent = 'Omega Core plan. ' + s.label + '. ' + (s.vault ? 'Protected vault room holds ' + s.vault.eth + ' ETH. ' : 'Vault room not built. ') + (s.wallet ? 'Courtyard wallet ' + s.wallet.eth + ' ETH.' : 'Courtyard empty, no wallet.') + ' Demo data.';
      g('.l-vault').classList.toggle('is-empty', !s.vault);
      g('.l-court').classList.toggle('is-empty', !s.wallet);
      g('.l-door').style.display = s.vault ? '' : 'none';
      // labels
      var L = '';
      if (s.vault) {
        L += '<text class="v-k" x="0" y="' + (vy + 34) + '">' + (s.key === 'demo' ? 'DEMO VAULT' : 'VAULT') + '</text>';
        L += '<text class="v-n" x="0" y="' + (vy + 82) + '">' + s.vault.eth + '</text>';
        L += '<text class="v-u" x="0" y="' + (vy + 102) + '">ETH</text>';
        if (!compact) L += '<text class="v-s" x="0" y="' + (vy + 126) + '">' + s.vault.usdc + ' USDC</text>';
      } else {
        L += '<text class="v-k" x="0" y="' + (vy + 60) + '">VAULT</text><text class="v-e" x="0" y="' + (vy + 84) + '">not built</text><text class="v-e2" x="0" y="' + (vy + 104) + '">nothing protected yet</text>';
      }
      if (s.wallet) {
        L += '<text class="c-k" x="-172" y="145">COURTYARD · ORDINARY WALLET</text>';
        L += '<text class="c-n" x="-172" y="' + (compact ? 180 : 176) + '">' + s.wallet.eth + ' <tspan class="c-u">ETH</tspan>' + (compact ? '' : '<tspan class="c-s" dx="10">' + s.wallet.usdc + ' USDC</tspan>') + '</text>';
        if (!compact) L += '<text class="c-s2" x="-172" y="195">Open ground. Not protected by Omega.</text>';
      } else {
        L += '<text class="c-k" x="-172" y="145">COURTYARD</text><text class="c-e" x="-172" y="174">No wallet connected</text>';
      }
      if (s.pending) L += '<text class="p-l" x="' + (gap / 2 + 14) + '" y="' + (vy + vh + 24) + '">+' + s.pending.eth + ' ETH <tspan class="p-l2">' + (compact ? 'not final' : 'in the doorway · not final') + '</tspan></text>';
      if (s.final) L += '<text class="p-l2" x="' + (gap / 2 + 14) + '" y="' + (vy + vh + 24) + '">' + (compact ? 'closed · final' : 'door closed · final at block ' + s.final.block) + '</text>';
      g('.l-labels').innerHTML = L;
      // risk: marker in the courtyard (the wallet is where the approval lives) with leader to Security
      var rk = '';
      if (s.risk) {
        var sx = ROOMS.security.x + ROOMS.security.w / 2, sy = ROOMS.security.y + ROOMS.security.h;
        rk += '<path class="rk-lead" d="M' + (sx + 30) + ' 160 V' + (sy + 8) + '"/>';
        rk += '<rect class="rk-zone" x="' + (sx - 8) + '" y="138" width="76" height="44" fill="url(#' + uid + 'r)"/>';
        rk += '<circle class="rk-dot" cx="' + (sx + 30) + '" cy="160" r="9"/><text class="rk-t" x="' + (sx + 30) + '" y="164">1</text>';
      }
      g('.l-risk').innerHTML = rk;
      host.querySelectorAll('.borb').forEach(function (b) {
        var it = O.orbitItem(b.dataset.orbit), h = b.querySelector('.borb-h');
        if (h) h.textContent = it.hint[s.key];
        b.setAttribute('aria-label', it.label + ': ' + it.hint[s.key]);
      });
      svg.querySelectorAll('.room').forEach(function (el) {
        el.classList.toggle('is-focus', O.focus === el.dataset.room);
        el.classList.toggle('is-risk', !!(s.risk && s.risk.orbit === el.dataset.room));
      });
      // door / parcel targets
      an.doorT = s.pending ? 1 : 0;              // open while a deposit is in transit
      an.parcelT = s.pending ? 0.45 : s.final ? 1 : 0;
      if (why === 'state' && s.final && O.prev && O.prev.pending) { an.parcel = 0.45; an.door = 1; }
      else if (why === 'state' && s.final) { an.parcel = 0.3; an.door = 1; }
      an.routeT = O.focus && O.focus !== 'proof' || O.focus === 'proof' ? 1 : 0;
      if (why === 'focus' || why === 'hover' || why === 'open') an.route = 0;
      if (!O.motion) { an.door = an.doorT; an.parcel = an.parcelT; an.route = 1; }
    }
    O.on(render);

    function routeFor(id) {
      var m = ROOMS[id]; if (!m) return '';
      var d = m.door, sy = vy + vh + 14; // leave the vault through its door, walk the corridor, enter the room's door
      var sx = d[0] < 0 ? -62 : 62;
      if (id === 'privacy') return 'M0 90 H-62 V-68 H0 V-96';
      return 'M0 90 H' + sx + ' V' + d[1] + ' H' + (d[0] + (d[0] < 0 ? -22 : 22));
    }

    O.animate(function (tm, motion) {
      var more = ptr.step(0.1);
      function ease(k, tgt, sp) { var v = an[k] + (an[tgt] - an[k]) * (motion ? sp : 1); if (Math.abs(an[tgt] - v) > 0.002) more = true; else v = an[tgt]; an[k] = v; }
      ease('door', 'doorT', 0.06); ease('parcel', 'parcelT', 0.035); ease('route', 'routeT', 0.08);
      // door: leaf rotates around the hinge; 0 = closed (leaf spans the opening), 1 = open 80°
      var a = (180 + an.door * 80) * Math.PI / 180;
      var lx = hx + Math.cos(a) * leafL, ly = hy + Math.sin(a) * leafL;
      var leaf = g('.leaf'); leaf.setAttribute('x1', hx); leaf.setAttribute('y1', hy); leaf.setAttribute('x2', r(lx)); leaf.setAttribute('y2', r(ly));
      g('.swing').setAttribute('d', an.door > 0.02 ? 'M' + (hx - leafL) + ' ' + hy + ' A' + leafL + ' ' + leafL + ' 0 0 1 ' + r(lx) + ' ' + r(ly) : '');
      // parcel: from the courtyard (0) to the threshold (0.45) to inside the vault (1)
      var p = an.parcel, py = 160 - p * 125, show = !!(O.state.pending || (O.state.final && p < 0.999));
      var pc = g('.l-parcel'); pc.style.opacity = show ? 1 : 0; pc.setAttribute('transform', 'translate(0 ' + r(py) + ')');
      // pointer: light direction → shadow offset gives the walls height (oblique extrusion)
      var ox = r(-ptr.x * 7 + 4), oy = r(-ptr.y * 7 + 5);
      var sh = g('.l-shadow'); sh.setAttribute('transform', 'translate(' + ox + ' ' + oy + ')');
      g('.l-plan').setAttribute('transform', 'translate(' + r(ptr.x * 4) + ' ' + r(ptr.y * 4) + ')');
      // route to focused room (exploration map)
      var rt = g('.route');
      if (O.focus && ROOMS[O.focus]) {
        rt.setAttribute('d', routeFor(O.focus));
        var len = 420; rt.style.strokeDasharray = '3 5'; rt.style.opacity = 1;
        rt.style.clipPath = 'inset(0 0 0 0)';
        rt.style.strokeDashoffset = r((1 - an.route) * 40);
        rt.style.opacity = an.route.toFixed(2);
      } else rt.style.opacity = 0;
      return more;
    });
    // shadow = copy of the vault walls
    g('.l-shadow').innerHTML = '<g class="sh">' + walls + '</g>';
    return { host: host };
  }
  window.OmegaCoreB = { mount: mount, ROOMS: ROOMS };
})();
