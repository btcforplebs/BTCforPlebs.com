// Primal worm tracker. Read-only: it opens relay sockets, sends REQ and
// CLOSE, and nothing else. No signer, no window.nostr, no EVENT is ever sent.
// Untrusted text (profile names) only ever reaches the page through
// textContent, truncated. Note content is never shown at all.
'use strict';
(() => {
  const START = Date.UTC(2026, 11, 9, 12, 0, 0) / 1000; // worm first seen 12:53Z
  const REFRESH_MS = 60 * 1000;

  // NIP-50 search relays: find worm notes by text.
  const SEARCH = ['wss://relay.ditto.pub', 'wss://search.nos.today', 'wss://relay.nostr.band', 'wss://nostr.wine'];
  // Big relays without search: scan recent kind 1, and backfill known victims.
  const SCAN = ['wss://relay.primal.net', 'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.snort.social', 'wss://nostr.mom'];
  // Profile (kind 0) relays.
  const PROFILE = ['wss://purplepag.es', 'wss://user.kindpag.es', 'wss://relay.primal.net', 'wss://relay.damus.io'];

  const victims = new Map(); // pubkey -> { first: unix seconds }
  const names = new Map();   // pubkey -> { name, at }
  const backfilled = new Set();
  let lastSearch = START;
  let lastScan = 0;
  let running = false;

  const HEX64 = /^[0-9a-f]{64}$/;
  function isWorm(ev) {
    if (!ev || ev.kind !== 1 || typeof ev.content !== 'string') return false;
    if (typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey)) return false;
    if (typeof ev.created_at !== 'number' || ev.created_at < START) return false;
    if (ev.created_at > Date.now() / 1000 + 600) return false;
    const c = ev.content;
    if (!/javascript:/i.test(c)) return false;
    return /^\s*gm\b/i.test(c) || /\bx5\d{4}-/i.test(c);
  }

  // One socket per query; resolves with the events seen before EOSE/timeout.
  function query(url, filter, timeoutMs = 12000) {
    return new Promise((resolve) => {
      const out = [];
      let ws;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(['CLOSE', 'q'])); } catch (_) {}
        try { if (ws) ws.close(); } catch (_) {}
        resolve(out);
      };
      const timer = setTimeout(finish, timeoutMs);
      try { ws = new WebSocket(url); } catch (_) { finish(); return; }
      ws.onerror = finish;
      ws.onclose = finish;
      ws.onopen = () => { try { ws.send(JSON.stringify(['REQ', 'q', filter])); } catch (_) { finish(); } };
      ws.onmessage = (m) => {
        let d;
        try { d = JSON.parse(m.data); } catch (_) { return; }
        if (!Array.isArray(d)) return;
        if (d[0] === 'EVENT' && d[2] && typeof d[2] === 'object') out.push(d[2]);
        else if (d[0] === 'EOSE' || d[0] === 'CLOSED') finish();
      };
    });
  }

  function record(ev) {
    if (!isWorm(ev)) return false;
    const v = victims.get(ev.pubkey);
    if (!v) { victims.set(ev.pubkey, { first: ev.created_at }); scheduleRender(); return true; }
    if (ev.created_at < v.first) v.first = ev.created_at;
    return false;
  }

  // Page back through a search relay with `until` until we pass `since`.
  async function searchRelay(url, since) {
    let until = Math.floor(Date.now() / 1000) + 60;
    for (let page = 0; page < 40; page++) {
      const evs = await query(url, { kinds: [1], search: 'javascript', since, until, limit: 500 });
      if (!evs.length) return;
      let oldest = until;
      for (const ev of evs) {
        record(ev);
        if (typeof ev.created_at === 'number' && ev.created_at < oldest) oldest = ev.created_at;
      }
      if (oldest <= since || oldest >= until) return;
      until = oldest - 1;
    }
  }

  async function scanRecent(since) {
    await Promise.all(SCAN.map(async (url) => {
      for (const ev of await query(url, { kinds: [1], since, limit: 2000 })) record(ev);
    }));
  }

  function chunks(arr, n) {
    const out = [];
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }

  // For newly found victims, look for their earliest worm note on big relays.
  async function backfill() {
    const todo = [...victims.keys()].filter((pk) => !backfilled.has(pk));
    todo.forEach((pk) => backfilled.add(pk));
    for (const group of chunks(todo, 50)) {
      await Promise.all(SCAN.map(async (url) => {
        for (const ev of await query(url, { kinds: [1], authors: group, since: START, limit: 1000 })) record(ev);
      }));
    }
  }

  async function profiles() {
    const todo = [...victims.keys()].filter((pk) => !names.has(pk));
    for (const group of chunks(todo, 100)) {
      await Promise.all(PROFILE.map(async (url) => {
        for (const ev of await query(url, { kinds: [0], authors: group })) {
          if (!ev || ev.kind !== 0 || typeof ev.content !== 'string' || !victims.has(ev.pubkey)) continue;
          const prev = names.get(ev.pubkey);
          if (prev && prev.at >= ev.created_at) continue;
          let meta;
          try { meta = JSON.parse(ev.content); } catch (_) { continue; }
          if (!meta || typeof meta !== 'object') continue;
          const raw = [meta.display_name, meta.displayName, meta.name].find((s) => typeof s === 'string' && s.trim());
          names.set(ev.pubkey, { name: raw ? cleanText(raw, 48) : '', at: ev.created_at });
        }
      }));
    }
  }

  // Strip control, zero-width and bidi-override characters, then truncate.
  function cleanText(s, max) {
    const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '').trim();
    const chars = Array.from(t);
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
  }

  // --- bech32 npub encoding (BIP-173), no dependencies ---
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  function polymod(values) {
    const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const b = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
    }
    return chk;
  }
  function npub(hex) {
    const bytes = hex.match(/../g).map((h) => parseInt(h, 16));
    const words = [];
    let acc = 0, bits = 0;
    for (const b of bytes) {
      acc = (acc << 8) | b; bits += 8;
      while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); }
    }
    if (bits > 0) words.push((acc << (5 - bits)) & 31);
    const hrp = 'npub';
    const expand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
    const mod = polymod(expand.concat(words, [0, 0, 0, 0, 0, 0])) ^ 1;
    const check = [];
    for (let i = 0; i < 6; i++) check.push((mod >> (5 * (5 - i))) & 31);
    return hrp + '1' + words.concat(check).map((w) => CHARSET[w]).join('');
  }
  function shortNpub(hex) { const n = npub(hex); return n.slice(0, 14) + '…' + n.slice(-6); }

  // --- rendering: DOM APIs and textContent only ---
  const $ = (id) => document.getElementById(id);
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmtTime(sec) {
    return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  }

  function renderList() {
    const rows = [...victims.entries()].sort((a, b) => b[1].first - a[1].first);
    const frag = document.createDocumentFragment();
    for (const [pk, v] of rows) {
      const li = el('li');
      const n = names.get(pk);
      li.appendChild(el('span', 'name', n && n.name ? n.name : '(no name)'));
      const np = el('span', 'npub', shortNpub(pk));
      np.title = npub(pk);
      li.appendChild(np);
      li.appendChild(el('span', 'when', fmtTime(v.first)));
      frag.appendChild(li);
    }
    $('list').replaceChildren(frag);
    $('count').textContent = String(victims.size);
  }

  function renderChart() {
    const SVG = 'http://www.w3.org/2000/svg';
    const h0 = Math.floor(START / 3600);
    const h1 = Math.floor(Date.now() / 3600000);
    const n = Math.max(1, h1 - h0 + 1);
    const counts = new Array(n).fill(0);
    for (const v of victims.values()) {
      const i = Math.floor(v.first / 3600) - h0;
      if (i >= 0 && i < n) counts[i]++;
    }
    const max = Math.max(1, ...counts);
    const W = 760, H = 220, L = 34, B = 30, T = 10;
    const bw = (W - L - 4) / n;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const add = (tag, attrs, text) => {
      const e = document.createElementNS(SVG, tag);
      for (const k in attrs) e.setAttribute(k, String(attrs[k]));
      if (text != null) e.textContent = text;
      svg.appendChild(e);
      return e;
    };
    const y = (c) => H - B - (c / max) * (H - B - T);
    add('line', { class: 'axis', x1: L, y1: H - B, x2: W, y2: H - B });
    add('text', { x: L - 4, y: y(max) + 4, 'text-anchor': 'end' }, String(max));
    add('text', { x: L - 4, y: H - B + 4, 'text-anchor': 'end' }, '0');
    counts.forEach((c, i) => {
      const x = L + i * bw;
      if (c) {
        const r = add('rect', { class: 'bar', x: x + 0.5, y: y(c), width: Math.max(1, bw - 1), height: H - B - y(c) });
        const t = document.createElementNS(SVG, 'title');
        t.textContent = `${fmtTime((h0 + i) * 3600)}: ${c}`;
        r.appendChild(t);
      }
      const hour = (h0 + i) % 24;
      if (hour % 6 === 0) {
        const d = new Date((h0 + i) * 3600000);
        const label = hour === 0 ? `${d.getUTCDate()} ${d.toLocaleString('en', { month: 'short', timeZone: 'UTC' })}` : `${String(hour).padStart(2, '0')}:00`;
        add('text', { x: x + bw / 2, y: H - B + 16, 'text-anchor': 'middle' }, label);
      }
    });
    $('chart').replaceChildren(svg);
  }

  function render() { renderList(); renderChart(); }
  let renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => { renderTimer = null; render(); }, 500);
  }

  async function refresh() {
    if (running) return;
    running = true;
    const now = Math.floor(Date.now() / 1000);
    $('status').textContent = 'Checking relays…';
    try {
      const searchSince = Math.max(START, lastSearch - 900);
      const scanSince = lastScan ? lastScan - 120 : now - 3600;
      await Promise.all([
        ...SEARCH.map((url) => searchRelay(url, searchSince)),
        scanRecent(scanSince),
      ]);
      lastSearch = now;
      lastScan = now;
      render();
      await backfill();
      render();
      await profiles();
      render();
      $('status').textContent = `Last checked ${fmtTime(now)}. Refreshes every minute.`;
    } catch (_) {
      $('status').textContent = 'Some relays failed; retrying in a minute.';
    } finally {
      running = false;
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('relays').textContent = [...new Set([...SEARCH, ...SCAN, ...PROFILE])].join(' ');
    render();
    refresh();
    setInterval(refresh, REFRESH_MS);
  });
})();
