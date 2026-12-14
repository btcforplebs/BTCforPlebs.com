// One message across a FIPS mesh, driven by a slider.
// Plain JS, no library. The picture is a pure function of the slider value,
// so every position is a still in-between state and dragging back works the same.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var slider = $('jslider');
  if (!slider || !$('jsvg')) return;

  // Node positions (match the SVG) and the path the message takes.
  var N = { R: [180, 40], B: [95, 125], C: [265, 125], A: [45, 215], E: [145, 215], F: [215, 215], D: [315, 215] };
  var NAME = { A: 'You', B: 'B', R: 'root', C: 'C', D: 'Friend' };
  var PATH = ['A', 'B', 'R', 'C', 'D'];
  var LINKC = ['#0645ad', '#7a3fb0', '#0a7d6c', '#b0306a'];

  // Stage boundaries on the 0-1000 slider.
  var S = { write: 0, addr: 80, hs: 240, wrap: 480, hops: 560, deliver: 900, end: 1000 };
  var HOP = (S.deliver - S.hops) / 4;
  var STAGE_NAMES = ['write', 'address', 'handshake', 'wrap', 'hops', 'deliver'];

  // What each node's bloom-filter check shows at each hop (tag on the neighbor).
  var BLOOM = [
    { B: 'maybe' },
    { R: 'maybe', E: 'no' },
    { C: 'maybe', B: 'no' },
    { D: 'neighbor', F: 'no' }
  ];

  var CAP = {
    write: 'You write “hi, it’s me” to a friend. All your node needs is their node’s npub (their node key, not their Nostr npub).',
    addr: 'The node’s key becomes an address. A SHA-256 hash of its 32 public-key bytes (not the npub1 text), cut to 16 bytes, is the node_addr the mesh routes on. fd plus the first 15 of those bytes makes an IPv6 address, so ordinary apps can use it too.',
    hs1: 'First you agree on a key: a Noise XK handshake. Message 1 (SessionSetup) carries both your tree positions, and each node it passes remembers them. (If your node doesn’t know your friend’s position yet, a quick lookup finds it first.)',
    hs2: 'Message 2 (SessionAck) comes back the same way, so the nodes learn the way back too.',
    hs3: 'Message 3 tells your friend’s node which node you are, encrypted. Only now do they learn it. You two now share a session key nobody else has.',
    wrap: 'Two layers. Your message is sealed with the session key (gold, inside) that only your friend can open. Then it’s wrapped in the key for the link to your neighbor B (colored, outside).',
    hop0: 'Your node checks its neighbor’s bloom filter. B says “maybe”, and B is closer to your friend in the tree. Off it goes, over the You–B link.',
    hop1: 'B removes the outer layer and sees the hashed addresses of both ends (node_addrs), but can’t read the message. Bloom filters: root says “maybe”, E says “no”. B wraps it in the B–root link key and sends it on.',
    hop2: 'The root does the same: C says “maybe” and is closer to your friend. New outer layer, the root–C link key. The gold seal inside is never opened on the way.',
    hop3: 'Your friend is C’s direct neighbor, so C sends it straight there, wrapped in the C–Friend link key.',
    deliver: 'Your friend’s node removes the last link layer, then opens the gold seal with the shared session key. “hi, it’s me” arrives. No node on the way could read it, though they saw it pass.'
  };

  var el = {};
  ['jcap', 'jr0', 'jr1', 'jr2', 'jhl', 'jcB', 'jcR', 'jcC', 'jkA', 'jkD', 'jhs', 'jhsT', 'jbA', 'jbD', 'jder',
   'jd0', 'jd1', 'jd2', 'jd3', 'jd4', 'jpkt', 'jps', 'jpo', 'jtB', 'jtE', 'jtR', 'jtC', 'jtF', 'jtD'].forEach(function (id) { el[id] = $(id); });
  var stepBtns = Array.prototype.slice.call(document.querySelectorAll('#jsteps button'));

  // Write an attribute or text only when it changes (keeps each frame cheap).
  var cache = new Map();
  function set(node, key, val) {
    var m = cache.get(node);
    if (!m) { m = {}; cache.set(node, m); }
    if (m[key] === val) return;
    m[key] = val;
    if (key === 'text') node.textContent = val; else node.setAttribute(key, val);
  }
  function op(node, v) { set(node, 'opacity', v <= 0.001 ? '0' : v >= 0.999 ? '1' : v.toFixed(3)); }

  function clamp(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function ramp(t, a, b) { return clamp((t - a) / (b - a)); }
  function ease(x) { return x * x * (3 - 2 * x); }
  function lerp(a, b, x) { return a + (b - a) * x; }
  function along(u) { // u in [0, 4] along PATH
    var k = Math.min(3, Math.max(0, Math.floor(u))), f = u - k;
    var p = N[PATH[k]], q = N[PATH[k + 1]];
    return [lerp(p[0], q[0], f), lerp(p[1], q[1], f)];
  }

  function render(t) {
    var stage = t < S.addr ? 0 : t < S.hs ? 1 : t < S.wrap ? 2 : t < S.hops ? 3 : t < S.deliver ? 4 : 5;
    var cap, r0, r1, r2, valText;

    // 1. Write: the bubble by your node.
    var b = ease(ramp(t, 5, 60)) * (1 - ease(ramp(t, S.wrap + 5, S.wrap + 35)));
    op(el.jbA, b);

    // 2. Address: npub -> SHA-256 -> node_addr -> fd address, row by row.
    for (var i = 0; i < 5; i++) {
      var a0 = S.addr + i * 30;
      op(el['jd' + i], ease(ramp(t, a0, a0 + 24)));
    }
    op(el.jder, 1 - 0.55 * ease(ramp(t, S.hs, S.hs + 24)));

    // 3. Handshake: three messages along the path, out, back, out.
    var hsLen = S.wrap - S.hs;
    var h = clamp((t - S.hs) / hsLen) * 3;
    var m = Math.min(2, Math.floor(h)), hf = ease(h - m);
    var u = m === 1 ? 4 - 4 * hf : 4 * hf;
    var inHs = t >= S.hs && t <= S.wrap;
    op(el.jhs, inHs ? Math.min(ramp(t, S.hs, S.hs + 8), 1 - ramp(t, S.wrap - 8, S.wrap)) : 0);
    if (inHs) {
      var hp = along(u);
      set(el.jhs, 'transform', 'translate(' + hp[0].toFixed(1) + ' ' + hp[1].toFixed(1) + ')');
      set(el.jhsT, 'text', 'msg ' + (m + 1));
    }
    // Coordinates cached on B, root, C as message 1 passes them.
    var u1 = t < S.hs ? 0 : t >= S.hs + hsLen / 3 ? 4 : 4 * ease((t - S.hs) / (hsLen / 3));
    op(el.jcB, clamp((u1 - 1 + 0.15) * 4));
    op(el.jcR, clamp((u1 - 2 + 0.15) * 4));
    op(el.jcC, clamp((u1 - 3 + 0.15) * 4));
    // Both ends hold the session key once message 3 lands.
    var k = ease(ramp(t, S.wrap - 18, S.wrap));
    op(el.jkA, k); op(el.jkD, k);

    // 4-6. The packet: wrap, hop, unwrap.
    var px = N.A[0], py = N.A[1], sp = 0, lp = 0, lc = LINKC[0], hk = 0, hf2 = 0;
    if (t >= S.wrap && t < S.hops) {
      sp = ease(ramp(t, S.wrap + 2, S.wrap + 40));
      lp = ease(ramp(t, S.wrap + 42, S.hops - 2));
    } else if (t >= S.hops && t < S.deliver) {
      sp = 1;
      var hu = (t - S.hops) / HOP;
      hk = Math.min(3, Math.floor(hu)); hf2 = hu - hk;
      lc = LINKC[hk];
      var wrapOn = hk === 0 ? 1 : ease(ramp(hf2, 0.15, 0.35));
      lp = wrapOn * (1 - ease(ramp(hf2, 0.85, 1)));
      var pos = along(hk + ease(ramp(hf2, 0.35, 0.85)));
      px = pos[0]; py = pos[1];
      // Highlight the link being crossed, in that link's key color.
      var p = N[PATH[hk]], q = N[PATH[hk + 1]];
      set(el.jhl, 'x1', p[0]); set(el.jhl, 'y1', p[1]); set(el.jhl, 'x2', q[0]); set(el.jhl, 'y2', q[1]);
      set(el.jhl, 'stroke', lc);
    } else if (t >= S.deliver) {
      px = N.D[0]; py = N.D[1];
      sp = 1 - ease(ramp(t, S.deliver + 5, S.deliver + 50));
    }
    var hlOp = (t >= S.hops && t < S.deliver) ? Math.min(ramp(hf2, 0.25, 0.4), 1 - ramp(hf2, 0.85, 1)) : 0;
    op(el.jhl, hlOp);
    op(el.jpkt, ramp(t, S.wrap, S.wrap + 10) * (1 - ramp(t, S.deliver + 50, S.deliver + 70)));
    set(el.jpkt, 'transform', 'translate(' + px.toFixed(1) + ' ' + py.toFixed(1) + ')');
    set(el.jps, 'stroke-dashoffset', (1 - sp).toFixed(3));
    set(el.jps, 'fill-opacity', (0.92 * sp).toFixed(3));
    set(el.jpo, 'stroke-dashoffset', (1 - lp).toFixed(3));
    set(el.jpo, 'stroke', lc);

    // Bloom-filter answers, shown while the packet sits at a node.
    var tags = { B: 0, E: 0, R: 0, C: 0, F: 0, D: 0 }, words = {};
    if (t >= S.hops && t < S.deliver) {
      var bump = Math.min(ramp(hf2, 0.0, 0.08), 1 - ramp(hf2, 0.45, 0.6));
      if (hk === 0 && t < S.hops + 8) bump = ramp(t, S.hops, S.hops + 8);
      var row = BLOOM[hk];
      for (var n in row) { tags[n] = bump; words[n] = row[n]; }
    }
    ['B', 'E', 'R', 'C', 'F', 'D'].forEach(function (n) {
      var g = el['jt' + n];
      op(g, tags[n]);
      if (words[n]) {
        var yes = words[n] !== 'no';
        set(g.firstElementChild, 'fill', yes ? '#1d6b2a' : '#e2e2e2');
        set(g.lastElementChild, 'fill', yes ? '#fff' : '#333');
        set(g.lastElementChild, 'text', words[n] === 'neighbor' ? 'direct peer' : words[n] === 'maybe' ? 'bloom: maybe' : 'bloom: no');
      }
    });

    // Friend's bubble.
    op(el.jbD, ease(ramp(t, S.deliver + 55, S.end - 5)));

    // Caption and readout.
    var dist = 4;
    if (stage === 0) {
      cap = CAP.write; r0 = 'To node: npub193xd67jtpnhz9p…cnz4ysvr282t'; r1 = 'From: your node'; r2 = 'Layers: none yet';
      valText = 'write';
    } else if (stage === 1) {
      cap = CAP.addr; r0 = 'Name: npub193xd67…svr282t.fips'; r1 = 'node_addr: 6802cebba142a5d7…'; r2 = 'IPv6: fd68:2ce:bba1:42a5:…';
      valText = 'address';
    } else if (stage === 2) {
      cap = CAP['hs' + (m + 1)];
      r0 = 'Noise XK, message ' + (m + 1) + ' of 3: ' + ['SessionSetup', 'SessionAck', 'SessionMsg3'][m];
      r1 = 'Your tree position: You → B → root'; r2 = 'Friend’s position: Friend → C → root';
      valText = 'handshake, message ' + (m + 1) + ' of 3';
    } else if (stage === 3) {
      cap = CAP.wrap; r0 = 'Inside: session key, You ↔ Friend'; r1 = 'Outside: link key, You ↔ B'; r2 = 'Tree distance to your friend: 4 hops';
      valText = 'wrap in two layers';
    } else if (stage === 4) {
      cap = CAP['hop' + hk];
      var at = hf2 < 0.6 ? hk : hk + 1;
      dist = 4 - at;
      r0 = 'Inside: session key, sealed the whole way';
      r1 = 'Outside: link key, ' + NAME[PATH[hk]] + ' ↔ ' + NAME[PATH[hk + 1]];
      r2 = 'Tree distance to your friend: ' + dist + (dist === 1 ? ' hop' : ' hops');
      valText = 'hop ' + (hk + 1) + ' of 4, ' + NAME[PATH[hk]] + ' to ' + NAME[PATH[hk + 1]];
    } else {
      cap = CAP.deliver; r0 = 'Inside: opened by your friend'; r1 = 'Outside: removed at the last hop'; r2 = 'Delivered after 4 hops';
      valText = 'delivered';
    }
    set(el.jcap, 'text', cap);
    set(el.jr0, 'text', r0); set(el.jr1, 'text', r1); set(el.jr2, 'text', r2);
    set(slider, 'aria-valuetext', 'Step ' + (stage + 1) + ' of 6, ' + valText);
    stepBtns.forEach(function (btn, i) {
      if (i === stage) btn.setAttribute('aria-current', 'step'); else btn.removeAttribute('aria-current');
    });
  }

  // Draw at most once per frame, whatever the input rate.
  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () { pending = false; render(+slider.value); });
  }
  slider.addEventListener('input', schedule);

  // Arrow keys move 1% (Shift: 0.1%), Page keys 10%; Home/End stay native.
  slider.addEventListener('keydown', function (e) {
    var d = 0;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') d = e.shiftKey ? 1 : 10;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') d = e.shiftKey ? -1 : -10;
    else if (e.key === 'PageUp') d = 100;
    else if (e.key === 'PageDown') d = -100;
    if (!d) return;
    e.preventDefault();
    slider.value = Math.max(0, Math.min(1000, +slider.value + d));
    schedule();
  });

  stepBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      slider.value = btn.getAttribute('data-at');
      schedule();
    });
  });

  render(+slider.value);
})();
