/* OMEGA prototype engine — shared by all 9 prototypes.
   State model for CORE / ORBIT / PULSE / PROOF, prototype toolbar, motion policy,
   roving-focus orbit, live announcements and a visibility-aware animation loop.
   All amounts are DEMO strings (never floats for value logic); `n` fields are drawing ratios only. */
(function () {
  'use strict';
  var qs = new URLSearchParams(location.search);
  var root = document.documentElement;

  var STATES = {
    demo: {
      key: 'demo', label: 'No wallet · demo', short: 'Demo',
      chain: 'No network · demo', account: 'Demo vault', addr: 'not connected',
      vault: { eth: '2.4000', usdc: '1,200.00', n: 2.4 }, wallet: null,
      pending: null, final: null, risk: null,
      title: 'Exploring a demo vault',
      status: 'Synthetic data. No wallet is connected.',
      primary: { label: 'Connect wallet', sub: 'or keep exploring the demo' },
      proof: [
        ['Mode', 'Demo, isolated from live actions'],
        ['Network', 'none connected'],
        ['Vault contract', 'none (synthetic)'],
        ['Last settlement', 'none'],
      ],
      announce: 'Demo mode. Synthetic vault, no wallet connected.'
    },
    connected: {
      key: 'connected', label: 'Connected · no vault', short: 'No vault',
      chain: 'Robinhood Chain · 4663', account: 'Wallet 0x7a3f…91c2', addr: '0x7a3f…91c2',
      vault: null, wallet: { eth: '1.2500', usdc: '310.00', n: 1.25 },
      pending: null, final: null, risk: null,
      title: 'No vault yet',
      status: 'Wallet connected. Nothing in this wallet is protected by Omega.',
      primary: { label: 'Create vault', sub: 'A separate, explicit step. Nothing is signed yet.' },
      proof: [
        ['Wallet', '0x7a3f…91c2'],
        ['Network', 'Robinhood Chain · 4663'],
        ['Vault', 'not created'],
        ['Protected assets', 'none'],
      ],
      announce: 'Wallet connected. No vault yet.'
    },
    pending: {
      key: 'pending', label: 'Deposit pending', short: 'Pending',
      chain: 'Robinhood Chain · 4663', account: 'Vault Ω-01', addr: '0x7a3f…91c2',
      vault: { eth: '2.4000', usdc: '1,200.00', n: 2.4 }, wallet: { eth: '0.7500', usdc: '310.00', n: 0.75 },
      pending: { eth: '0.5000', n: 0.5, stage: 1, stages: ['Signed', 'Submitted', 'In L2 block', 'Final'] },
      final: null, risk: null,
      title: '0.5000 ETH in transit',
      status: 'Deposit submitted. Not final. The vault balance has not changed yet.',
      primary: { label: 'Track deposit', sub: 'Safe to close. Status resumes when you return.' },
      proof: [
        ['Transaction', '0x5c1e…a74b'],
        ['Stage', 'Submitted · waiting for inclusion'],
        ['Network', 'Robinhood Chain · 4663'],
        ['Finality', 'not yet'],
      ],
      announce: 'Deposit pending. 0.5000 ETH submitted, not final.'
    },
    final: {
      key: 'final', label: 'Deposit final', short: 'Final',
      chain: 'Robinhood Chain · 4663', account: 'Vault Ω-01', addr: '0x7a3f…91c2',
      vault: { eth: '2.9000', usdc: '1,200.00', n: 2.9 }, wallet: { eth: '0.7500', usdc: '310.00', n: 0.75 },
      pending: null, final: { eth: '0.5000', n: 0.5, block: '1,284,331', at: '14:02 UTC' }, risk: null,
      title: 'Deposit final',
      status: '0.5000 ETH settled into the vault at block 1,284,331.',
      primary: { label: 'Manage vault', sub: 'Recovery: 2 of 3 guardians set' },
      proof: [
        ['Transaction', '0x5c1e…a74b'],
        ['Block', '1,284,331 · 14:02 UTC'],
        ['Network', 'Robinhood Chain · 4663'],
        ['Finality', 'final'],
      ],
      announce: 'Deposit final. Vault now holds 2.9000 ETH, demo data.'
    },
    risk: {
      key: 'risk', label: 'Risk detected', short: 'Risk',
      chain: 'Robinhood Chain · 4663', account: 'Vault Ω-01', addr: '0x7a3f…91c2',
      vault: { eth: '2.9000', usdc: '1,200.00', n: 2.9 }, wallet: { eth: '0.7500', usdc: '310.00', n: 0.75 },
      pending: null, final: null,
      risk: {
        orbit: 'security', title: 'Unlimited USDC approval',
        reason: 'Spender 0x9f2c…e01b is unverified and can move all USDC in your connected wallet. Vault assets are separate.',
        action: 'Review approval', note: 'Revoking needs a wallet signature.',
        evidence: 'Allowance: confirmed onchain. “Unverified”: heuristic.'
      },
      title: '1 risk in your wallet',
      status: 'Unlimited USDC approval to an unverified spender.',
      primary: { label: 'Review approval', sub: 'Revoking needs a wallet signature.' },
      proof: [
        ['Finding', 'ERC-20 approval, unlimited'],
        ['Spender', '0x9f2c…e01b (unverified)'],
        ['Source', 'onchain allowance read'],
        ['Checked', '2 min ago'],
      ],
      announce: 'Risk detected. Unlimited USDC approval to an unverified spender. Review approval.'
    }
  };
  var ORDER = ['demo', 'connected', 'pending', 'final', 'risk'];
  var ORBIT = [
    { id: 'protect', label: 'Protect', hint: { demo: 'Walk through a demo deposit', connected: 'Create a vault first', pending: 'One deposit in transit', final: 'Add assets to the vault', risk: 'Add assets to the vault' } },
    { id: 'privacy', label: 'Privacy', hint: { demo: 'Shield synthetic fields', connected: 'Pools need a vault', pending: 'Available after finality', final: 'Choose a supported pool', risk: 'Choose a supported pool' } },
    { id: 'activity', label: 'Activity', hint: { demo: 'Demo history', connected: 'No activity yet', pending: '1 pending', final: '1 finalized today', risk: '1 finalized today' } },
    { id: 'security', label: 'Security', hint: { demo: 'Explore demo checks', connected: '0 findings · 2 approvals', pending: '0 findings', final: '0 findings · not a guarantee', risk: '1 finding: unlimited approval' } },
    { id: 'proof', label: 'Proof', hint: { demo: 'How settlement is shown', connected: 'Nothing settled yet', pending: 'Stage 2 of 4', final: 'Block 1,284,331', risk: 'Allowance evidence' } }
  ];

  var reduce = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var O = window.OMEGA = {
    STATES: STATES, ORDER: ORDER, ORBIT: ORBIT,
    state: STATES[qs.get('state')] || STATES.demo,
    prev: null,
    motion: qs.has('motion') ? qs.get('motion') !== 'off' : !reduce.matches,
    text: qs.get('text') === '1',
    focus: null, open: null,
    frames: 0, subs: []
  };

  O.on = function (fn) { O.subs.push(fn); fn(O, 'init'); };
  O.emit = function (why) { for (var i = 0; i < O.subs.length; i++) O.subs[i](O, why); syncRoot(); O.wake(); };
  function syncRoot() {
    root.dataset.state = O.state.key;
    root.dataset.motion = O.motion ? 'on' : 'off';
    root.dataset.text = O.text ? 'on' : 'off';
  }
  O.set = function (key) {
    if (!STATES[key] || STATES[key] === O.state) return;
    O.prev = O.state; O.state = STATES[key]; O.open = null;
    O.changedAt = performance.now();
    O.emit('state'); O.say(O.state.announce);
  };
  O.setMotion = function (on) { O.motion = !!on; O.emit('motion'); O.say(on ? 'Motion on' : 'Motion off. Static rendering.'); };
  O.setText = function (on) { O.text = !!on; O.emit('text'); };
  O.focusOrbit = function (id, why) { O.focus = id; O.emit(why || 'focus'); };
  O.openOrbit = function (id) {
    O.open = (O.open === id) ? null : id; O.focus = id; O.emit('open');
    var it = O.orbitItem(id);
    if (O.open) O.say(it.label + ': ' + it.hint[O.state.key]);
  };
  O.orbitItem = function (id) { for (var i = 0; i < ORBIT.length; i++) if (ORBIT[i].id === id) return ORBIT[i]; return null; };
  O.changedAt = performance.now();
  O.since = function () { return performance.now() - O.changedAt; };

  /* --- PULSE: live region + subscribers can flash locally --- */
  var live;
  O.say = function (msg) {
    if (!live) return;
    live.textContent = '';
    setTimeout(function () { live.textContent = msg; }, 30);
  };
  O.pulse = function (kind, msg) { O.lastPulse = { kind: kind, msg: msg, t: performance.now() }; O.emit('pulse'); if (msg) O.say(msg); };

  /* --- Linear text equivalent of the Core --- */
  O.textRows = function (s) {
    s = s || O.state;
    var rows = [['State', s.label + ' · DEMO data']];
    rows.push(['Network', s.chain]);
    rows.push(['Protected (vault)', s.vault ? s.vault.eth + ' ETH · ' + s.vault.usdc + ' USDC' : 'no vault']);
    rows.push(['Ordinary (wallet)', s.wallet ? s.wallet.eth + ' ETH · ' + s.wallet.usdc + ' USDC' : 'not connected']);
    if (s.pending) rows.push(['Pending', '+' + s.pending.eth + ' ETH · ' + s.pending.stages[s.pending.stage] + ' · not final']);
    if (s.final) rows.push(['Settled', '+' + s.final.eth + ' ETH · block ' + s.final.block]);
    if (s.risk) rows.push(['Risk', s.risk.title + '. ' + s.risk.reason + ' Action: ' + s.risk.action + '.']);
    rows.push(['Next action', s.primary.label]);
    return rows;
  };
  O.renderTextList = function (el) {
    var h = '';
    O.textRows().forEach(function (r) { h += '<div class="om-row"><dt>' + r[0] + '</dt><dd>' + r[1] + '</dd></div>'; });
    el.innerHTML = h;
  };

  /* --- Visibility-aware animation loop. Tickers return true while they still need frames. --- */
  // Tickers return true (needs full frame rate, e.g. easing after input), 'ambient' (slow decorative
  // loop such as marching dashes, throttled to ~15 fps) or false (settled). No frames run when hidden.
  var raf = 0, timer = 0, tickers = [];
  O.animate = function (fn) { tickers.push(fn); O.wake(); };
  function frame(t) {
    raf = 0;
    if (document.hidden) return;
    O.frames++;
    var more = false;
    for (var i = 0; i < tickers.length; i++) { var r = tickers[i](t, O.motion); if (r === true) more = true; else if (r && !more) more = 'ambient'; }
    if (!more || !O.motion) return;
    if (more === true) raf = requestAnimationFrame(frame);
    else timer = setTimeout(function () { timer = 0; if (!document.hidden) raf = requestAnimationFrame(frame); }, 66);
  }
  O.wake = function () {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (!raf && !document.hidden) raf = requestAnimationFrame(frame);
  };
  O.isRunning = function () { return !!raf; };
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { cancelAnimationFrame(raf); raf = 0; clearTimeout(timer); timer = 0; } else O.wake();
  });

  /* --- Pointer helper: normalized -1..1 relative to an element, eased --- */
  O.pointer = function (el) {
    var p = { x: 0, y: 0, tx: 0, ty: 0, inside: false };
    function mv(e) {
      var r = el.getBoundingClientRect();
      p.tx = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
      p.ty = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
      p.inside = true; O.wake();
    }
    el.addEventListener('pointermove', mv, { passive: true });
    el.addEventListener('pointerdown', mv, { passive: true });
    el.addEventListener('pointerleave', function () { p.tx = 0; p.ty = 0; p.inside = false; O.wake(); });
    p.step = function (k) {
      k = k || 0.12;
      if (!O.motion) { p.x = 0; p.y = 0; return false; }
      p.x += (p.tx - p.x) * k; p.y += (p.ty - p.y) * k;
      return Math.abs(p.tx - p.x) > 0.001 || Math.abs(p.ty - p.y) > 0.001;
    };
    return p;
  };

  /* --- Orbit: roving tabindex + arrow keys. Items need [data-orbit=id]. --- */
  O.bindOrbit = function (group) {
    var items = [].slice.call(group.querySelectorAll('[data-orbit]'));
    group.setAttribute('role', 'toolbar');
    if (!group.getAttribute('aria-label')) group.setAttribute('aria-label', 'Core destinations');
    function idx(id) { for (var i = 0; i < items.length; i++) if (items[i].dataset.orbit === id) return i; return 0; }
    function sync() {
      var cur = O.focus || items[0].dataset.orbit;
      items.forEach(function (b) {
        var id = b.dataset.orbit;
        b.tabIndex = id === cur ? 0 : -1;
        b.setAttribute('aria-expanded', O.open === id ? 'true' : 'false');
        b.classList.toggle('is-focus', O.focus === id);
        b.classList.toggle('is-open', O.open === id);
        b.classList.toggle('is-risk', !!(O.state.risk && O.state.risk.orbit === id));
      });
    }
    items.forEach(function (b) {
      b.addEventListener('click', function () { O.openOrbit(b.dataset.orbit); });
      b.addEventListener('focus', function () { if (O.focus !== b.dataset.orbit) O.focusOrbit(b.dataset.orbit); });
      b.addEventListener('pointerenter', function () { if (O.focus !== b.dataset.orbit) O.focusOrbit(b.dataset.orbit, 'hover'); });
      b.addEventListener('keydown', function (e) {
        var i = idx(b.dataset.orbit), n = items.length, j = -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % n;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + n) % n;
        else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = n - 1;
        else if (e.key === 'Escape') { O.open = null; O.emit('open'); return; }
        if (j >= 0) { e.preventDefault(); items[j].focus(); }
      });
    });
    O.on(function () { sync(); });
  };

  /* --- Prototype toolbar (not part of the design language) --- */
  function buildBar() {
    var bar = document.createElement('div');
    bar.className = 'proto-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Prototype controls');
    var h = '<span class="pb-tag">Prototype · DEMO data</span><div class="pb-states" role="radiogroup" aria-label="Demo state">';
    ORDER.forEach(function (k, i) {
      h += '<button type="button" role="radio" data-s="' + k + '" title="Key ' + (i + 1) + '"><span class="pb-n">' + (i + 1) + '</span>' + STATES[k].label + '</button>';
    });
    h += '</div><button type="button" class="pb-motion" aria-pressed="true"></button><button type="button" class="pb-text" aria-pressed="false">Text view</button>';
    bar.innerHTML = h;
    document.body.appendChild(bar);
    bar.querySelectorAll('[data-s]').forEach(function (b) { b.addEventListener('click', function () { O.set(b.dataset.s); }); });
    bar.querySelector('.pb-motion').addEventListener('click', function () { O.setMotion(!O.motion); });
    bar.querySelector('.pb-text').addEventListener('click', function () { O.setText(!O.text); });
    O.on(function () {
      bar.querySelectorAll('[data-s]').forEach(function (b) { b.setAttribute('aria-checked', b.dataset.s === O.state.key ? 'true' : 'false'); });
      var m = bar.querySelector('.pb-motion'); m.textContent = O.motion ? 'Motion: on' : 'Motion: off'; m.setAttribute('aria-pressed', O.motion ? 'true' : 'false');
      bar.querySelector('.pb-text').setAttribute('aria-pressed', O.text ? 'true' : 'false');
    });
    document.addEventListener('keydown', function (e) {
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (e.altKey || e.metaKey || e.ctrlKey) return;
      var n = parseInt(e.key, 10);
      if (n >= 1 && n <= 5) O.set(ORDER[n - 1]);
    });
  }

  function init() {
    live = document.createElement('div');
    live.className = 'om-live'; live.setAttribute('aria-live', 'polite'); live.setAttribute('role', 'status');
    document.body.appendChild(live);
    if (qs.get('bar') !== '0') buildBar();
    if (reduce.addEventListener) reduce.addEventListener('change', function (e) { if (e.matches) O.setMotion(false); });
    syncRoot();
    O.ready = true;
    O.emit('ready');
  }
  O.boot = function (fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { init(); fn && fn(O); });
    else { init(); fn && fn(O); }
  };
})();
