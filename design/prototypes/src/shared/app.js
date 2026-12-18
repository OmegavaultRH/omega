/* Shared glue for extension + mobile surfaces. Direction markup opts in via data-bind / data-quick / #sheet. */
(function () {
  var O = window.OMEGA;
  var QUICK = {
    send: { label: 'Send', desc: 'Opens the review screen: recipient, amount, fee and network are shown before any signature.' },
    receive: { label: 'Receive', desc: 'Shows your address and network with a checksum preview. No QR secrets, ever.' },
    swap: { label: 'Swap', desc: 'Input → route → review → signing → finality. Route privacy is shown and never changes silently.' },
    security: { label: 'Security', desc: 'Approvals, findings, devices and recovery status.' }
  };
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $$(sel, el) { return [].slice.call((el || document).querySelectorAll(sel)); }
  function rows(list) { return '<dl class="om-dl">' + list.map(function (r) { return '<div class="om-row"><dt>' + r[0] + '</dt><dd>' + r[1] + '</dd></div>'; }).join('') + '</dl>'; }
  var sheetFor = null;

  function sheetHTML(id) {
    var s = O.state, h = '';
    if (id === 'proof') {
      h += '<p class="sh-k">Proof · provenance</p><h3>' + (s.pending ? 'Settlement in progress' : s.final ? 'Settled onchain' : s.risk ? 'Evidence for this finding' : 'Nothing settled') + '</h3>';
      if (s.pending) h += '<ol class="stages-l">' + s.pending.stages.map(function (n, i) { return '<li class="' + (i < s.pending.stage ? 'done' : i === s.pending.stage ? 'now' : '') + '">' + n + '</li>'; }).join('') + '</ol>';
      h += rows(s.proof);
      h += '<p class="sh-note">DEMO values. In the product every row links to the explorer.</p>';
    } else if ((id === 'security') && s.risk) {
      h += '<p class="sh-k">Security · 1 finding</p><h3>' + s.risk.title + '</h3>';
      h += '<div class="risk-box"><p><strong>What:</strong> ' + s.risk.reason + '</p><p><strong>Evidence:</strong> ' + s.risk.evidence + '</p></div>';
      h += '<div class="sh-acts"><button type="button" class="btn btn-solid" data-ack="Review opened. Revoking needs a wallet signature.">' + s.risk.action + '</button><button type="button" class="btn" data-ack="Finding kept. It stays visible in Security.">Not now</button></div>';
      h += '<p class="sh-note">' + s.risk.note + ' Dismissing hides nothing from the timeline.</p>';
    } else if (QUICK[id] && id !== 'security') {
      h += '<p class="sh-k">Quick action</p><h3>' + QUICK[id].label + '</h3><p class="sh-p">' + QUICK[id].desc + '</p>';
      h += rows([['From', s.wallet ? 'Wallet ' + s.addr + ' · ' + s.wallet.eth + ' ETH' : 'connect a wallet first'], ['Network', s.chain]]);
      h += '<div class="sh-acts"><button type="button" class="btn btn-solid" data-ack="' + QUICK[id].label + ': prototype, nothing is signed."' + (s.wallet ? '' : ' disabled') + '>Continue</button></div>';
    } else {
      var it = O.orbitItem(id) || { label: QUICK[id].label, hint: {} };
      h += '<p class="sh-k">' + (it.label === 'Security' ? 'Security' : 'Destination') + '</p><h3>' + it.label + '</h3><p class="sh-p">' + (it.hint[s.key] || QUICK[id].desc) + '</p>';
      if (id === 'security') h += rows([['Findings', '0 known · not a guarantee'], ['Approvals', s.wallet ? '2 limited' : 'no wallet'], ['Recovery', s.vault && s.key !== 'demo' ? '2 of 3 guardians' : 'not set up']]);
      h += '<div class="sh-acts"><button type="button" class="btn btn-solid" data-ack="' + it.label + ' opened (prototype).">Open ' + it.label + '</button></div>';
    }
    return h;
  }

  function init() {
    var sheet = $('#sheet');
    function openSheet(id) {
      if (!sheet) return;
      sheetFor = id;
      $('[data-sheet-body]', sheet).innerHTML = sheetHTML(id);
      sheet.classList.add('is-open'); sheet.setAttribute('aria-hidden', 'false');
      sheet.removeAttribute('inert');
      $$('[data-ack]', sheet).forEach(function (b) { b.onclick = function () { O.pulse('ack', b.dataset.ack); closeSheet(); }; });
      var x = $('.sh-x', sheet); if (x) setTimeout(function () { x.focus(); }, 30);
    }
    function closeSheet() {
      if (!sheet || !sheetFor) return;
      var back = sheetFor; sheetFor = null;
      sheet.classList.remove('is-open'); sheet.setAttribute('aria-hidden', 'true'); sheet.setAttribute('inert', '');
      if (O.open) { O.open = null; O.emit('open'); }
      var f = document.querySelector('[data-orbit="' + back + '"],[data-quick="' + back + '"]'); if (f) f.focus();
    }
    O.openSheet = openSheet; O.closeSheet = closeSheet;
    if (sheet) {
      sheet.setAttribute('aria-hidden', 'true'); sheet.setAttribute('inert', '');
      var x = $('.sh-x', sheet); if (x) x.onclick = closeSheet;
      sheet.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheet(); });
    }
    $$('[data-quick]').forEach(function (b) {
      b.addEventListener('click', function () { O.pulse('quick', QUICK[b.dataset.quick].label); openSheet(b.dataset.quick); });
    });
    var prim = $('[data-bind="primary"]');
    if (prim) prim.addEventListener('click', function () {
      var s = O.state;
      if (s.risk) openSheet('security'); else if (s.pending || s.final) openSheet('proof');
      else O.pulse('ack', s.primary.label + ': prototype only, nothing is signed.');
    });
    O.on(function (O, why) {
      var s = O.state;
      function set(k, v) { $$('[data-bind="' + k + '"]').forEach(function (el) { el.textContent = v; }); }
      set('status', s.status); set('title', s.title); set('account', s.account); set('chain', s.chain);
      set('vault-eth', s.vault ? s.vault.eth : '—'); set('vault-usdc', s.vault ? s.vault.usdc + ' USDC' : 'no vault yet');
      set('wallet-eth', s.wallet ? s.wallet.eth : '—'); set('wallet-usdc', s.wallet ? s.wallet.usdc + ' USDC' : 'not connected');
      set('pending', s.pending ? '+' + s.pending.eth + ' ETH pending · not final' : s.final ? '+' + s.final.eth + ' ETH settled · block ' + s.final.block : '');
      set('primary-label', s.primary.label); set('primary-sub', s.primary.sub);
      set('state-label', s.label);
      $$('[data-quick="security"]').forEach(function (b) { b.classList.toggle('is-risk', !!s.risk); b.setAttribute('aria-label', s.risk ? 'Security: 1 finding' : 'Security'); });
      $$('[data-when]').forEach(function (el) { el.hidden = el.dataset.when.split(' ').indexOf(s.key) < 0; });
      $$('.core-text dl, [data-bind="text-list"]').forEach(function (el) { O.renderTextList(el); });
      if (why === 'open') { if (O.open) openSheet(O.open); else if (sheetFor && O.orbitItem(sheetFor)) closeSheet(); }
      if (why === 'state' && sheetFor) $('[data-sheet-body]', sheet).innerHTML = sheetHTML(sheetFor);
    });
  }
  O.bootApp = init;
})();
