/* C — proof tape: demo event log printed line by line (newest last). */
window.OmegaTapeC = function (el, max) {
  var O = window.OMEGA;
  O.on(function (O) {
    var s = O.state;
    var T = {
      demo: [['—', 'No events. The demo vault is synthetic.', '']],
      connected: [['14:00', 'Wallet connected 0x7a3f…91c2', ''], ['—', 'No vault. Nothing is protected yet.', '']],
      pending: [['14:00', 'Deposit signed · 0.5000 ETH', '✓'], ['14:00', 'Submitted 0x5c1e…a74b', '✓'], ['…', 'Waiting for L2 inclusion', '▨', 'wait']],
      final: [['14:00', 'Deposit signed · 0.5000 ETH', '✓'], ['14:01', 'Included in L2 block', '✓'], ['14:02', 'Final · block 1,284,331', '■']],
      risk: [['14:02', 'Final · block 1,284,331', '■'], ['14:05', 'Allowance scan · connected wallet', '✓'], ['14:05', '<b>Finding 01</b> · unlimited USDC approval', '→ 04', 'risk']]
    }[s.key];
    if (max) T = T.slice(-max);
    el.innerHTML = T.map(function (r, i) { return '<li class="' + (r[3] || '') + (i === T.length - 1 ? ' new' : '') + '"><time>' + r[0] + '</time><span>' + r[1] + '</span><span>' + r[2] + '</span></li>'; }).join('');
  });
};
