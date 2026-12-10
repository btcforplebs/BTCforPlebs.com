// Primal worm tracker. Read-only: it opens relay sockets, sends REQ and
// CLOSE, and nothing else. No signer, no window.nostr, no EVENT is ever sent.
// Untrusted text (profile names) only ever reaches the page through
// textContent, truncated. Note content is never shown at all.
'use strict';
(() => {
  const START = Date.UTC(2026, 11, 9, 12, 0, 0) / 1000; // worm first seen 12:53Z
  const REFRESH_MS = 60 * 1000;
  // Primal's announcement that v3.0.133 is live (issue #253 comment 7585067806).
  const FIX_AT = Date.UTC(2026, 11, 10, 11, 53, 29) / 1000;

  // Main source: relay.primal.net, where the worm mostly lives. Its kind-1
  // stream is paged back every minute (about 45k notes an hour, so a full
  // history scan is out of reach in a browser).
  const PRIMAL = 'wss://relay.primal.net';
  const PRIMAL_PAGES_FIRST = 60; // first load: roughly the last 30-40 minutes
  const PRIMAL_PAGES_MAX = 20;   // later refreshes: the last minute or two
  // History: NIP-50 search finds older worm notes by text.
  const SEARCH = ['wss://relay.ditto.pub', 'wss://search.nos.today'];
  // A couple of other big relays: recent kind 1, plus backfill of known victims.
  const SCAN = ['wss://relay.damus.io', 'wss://nos.lol'];
  const BACKFILL = [PRIMAL, ...SCAN];
  // Profile (kind 0) relays.
  const PROFILE = ['wss://purplepag.es', 'wss://relay.primal.net'];
  // Profiles are cached in localStorage for an hour, so a reload or a
  // refresh only asks relays for authors we have not seen recently.
  const NAME_TTL_MS = 60 * 60 * 1000;
  const NAME_KEY = 'primal-worm.names.v1';

  const victims = new Map(); // pubkey -> { first: unix seconds }
  const names = new Map();   // pubkey -> { name, at }
  const backfilled = new Set();
  const seenIds = new Set(); // worm note ids, so one note on many relays counts once
  let checked = 0;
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
    if (!isWorm(ev) || typeof ev.id !== 'string' || !HEX64.test(ev.id)) return false;
    if (seenIds.has(ev.id)) return false;
    seenIds.add(ev.id);
    const v = victims.get(ev.pubkey);
    if (!v) { victims.set(ev.pubkey, { first: ev.created_at, npub: npub(ev.pubkey) }); scheduleRender(); scheduleProfiles(); return true; }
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

  // Page Primal's kind-1 stream back from now to `since`.
  async function scanPrimal(since, maxPages) {
    let until = Math.floor(Date.now() / 1000) + 60;
    for (let page = 0; page < maxPages; page++) {
      const evs = await query(PRIMAL, { kinds: [1], since, until, limit: 500 });
      if (!evs.length) return;
      let oldest = until;
      for (const ev of evs) {
        checked++;
        record(ev);
        if (typeof ev.created_at === 'number' && ev.created_at < oldest) oldest = ev.created_at;
      }
      $('status').textContent = `Scanning relay.primal.net… ${checked.toLocaleString('en')} notes checked`;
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
      await Promise.all(BACKFILL.map(async (url) => {
        for (const ev of await query(url, { kinds: [1], authors: group, since: START, limit: 1000 })) record(ev);
      }));
    }
  }

  const asked = new Set();
  function loadNames() {
    let data;
    try { data = JSON.parse(localStorage.getItem(NAME_KEY) || '{}'); } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    const now = Date.now();
    for (const [pk, n] of Object.entries(data)) {
      if (!HEX64.test(pk) || !n || typeof n !== 'object' || typeof n.t !== 'number' || now - n.t > NAME_TTL_MS) continue;
      const str = (v, max) => (typeof v === 'string' ? cleanText(v, max) : '');
      names.set(pk, { name: str(n.name, 48), display: str(n.display, 48), nip05: str(n.nip05, 64), at: typeof n.at === 'number' ? n.at : 0, t: n.t });
      asked.add(pk);
    }
  }
  function saveNames() {
    const now = Date.now();
    const out = {};
    for (const [pk, n] of names) if (now - n.t <= NAME_TTL_MS) out[pk] = n;
    try { localStorage.setItem(NAME_KEY, JSON.stringify(out)); } catch (_) {}
  }
  // Re-ask relays for profiles whose cache entry has expired.
  function expireNames() {
    const now = Date.now();
    for (const [pk, n] of names) if (now - n.t > NAME_TTL_MS) asked.delete(pk);
  }
  let profilesBusy = false;
  let profileTimer = null;
  function scheduleProfiles() {
    if (profileTimer) return;
    profileTimer = setTimeout(async () => {
      profileTimer = null;
      if (profilesBusy) { scheduleProfiles(); return; }
      profilesBusy = true;
      try { await profiles(); } finally { profilesBusy = false; }
    }, 1500);
  }
  async function profiles() {
    const todo = [...victims.keys()].filter((pk) => !asked.has(pk));
    todo.forEach((pk) => asked.add(pk));
    if (!todo.length) return;
    const fetchedAt = Date.now();
    for (const group of chunks(todo, 500)) {
      await Promise.all(PROFILE.map(async (url) => {
        for (const ev of await query(url, { kinds: [0], authors: group })) {
          if (!ev || ev.kind !== 0 || typeof ev.content !== 'string' || !victims.has(ev.pubkey)) continue;
          const prev = names.get(ev.pubkey);
          if (prev && prev.at >= ev.created_at) { prev.t = fetchedAt; continue; }
          let meta;
          try { meta = JSON.parse(ev.content); } catch (_) { continue; }
          if (!meta || typeof meta !== 'object') continue;
          const pick = (v) => (typeof v === 'string' && v.trim() ? cleanText(v, 48) : '');
          names.set(ev.pubkey, {
            name: pick(meta.name),
            display: pick(meta.display_name) || pick(meta.displayName),
            nip05: typeof meta.nip05 === 'string' ? cleanText(meta.nip05.replace(/^_@/, ''), 64) : '',
            at: ev.created_at,
            t: fetchedAt,
          });
          scheduleRender();
        }
      }));
    }
    // Authors with no profile are cached as empty too, so we don't re-ask every minute.
    for (const pk of todo) if (!names.has(pk)) names.set(pk, { name: '', display: '', nip05: '', at: 0, t: fetchedAt });
    saveNames();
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
    const q = ($('q').value || '').trim().toLowerCase();
    const all = [...victims.entries()].sort((a, b) => b[1].first - a[1].first);
    const rows = q ? all.filter(([pk, v]) => {
      const n = names.get(pk) || {};
      return [n.name, n.display, n.nip05, v.npub, pk].some((f) => f && f.toLowerCase().includes(q));
    }) : all;
    const frag = document.createDocumentFragment();
    for (const [pk, v] of rows) {
      const li = el('li');
      const n = names.get(pk) || {};
      const who = el('span', 'who');
      who.appendChild(el('span', 'name', n.display || n.name || '(no name)'));
      if (n.display && n.name && n.name !== n.display) who.appendChild(el('span', 'alt', '@' + n.name));
      if (n.nip05) who.appendChild(el('span', 'nip05', n.nip05));
      li.appendChild(who);
      li.appendChild(el('span', 'when', fmtTime(v.first)));
      li.appendChild(el('span', 'npub', v.npub));
      frag.appendChild(li);
    }
    $('list').replaceChildren(frag);
    $('count').textContent = String(victims.size);
    let after = 0;
    for (const v of victims.values()) if (v.first >= FIX_AT) after++;
    $('sincefix').textContent = `Accounts first seen after the fix: ${after}.`;
    $('shown').textContent = q ? `Showing ${rows.length} of ${victims.size}.` : '';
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
    const fx = L + (FIX_AT / 3600 - h0) * bw;
    if (fx >= L && fx <= W) {
      add('line', { class: 'fixline', x1: fx, y1: T, x2: fx, y2: H - B });
      add('text', { class: 'fixlabel', x: fx - 4, y: T + 10, 'text-anchor': 'end' }, 'fix live');
    }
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
    expireNames();
    scheduleProfiles();
    $('status').textContent = 'Checking relays…';
    try {
      const searchSince = Math.max(START, lastSearch - 900);
      const scanSince = lastScan ? lastScan - 120 : now - 3600;
      await Promise.all([
        scanPrimal(scanSince, lastScan ? PRIMAL_PAGES_MAX : PRIMAL_PAGES_FIRST),
        ...SEARCH.map((url) => searchRelay(url, searchSince)),
        scanRecent(scanSince),
      ]);
      lastSearch = now;
      lastScan = now;
      render();
      await backfill();
      render();
      $('status').textContent = `${seenIds.size.toLocaleString('en')} worm notes found. Last checked ${fmtTime(now)}; refreshes every minute.`;
    } catch (_) {
      $('status').textContent = 'Some relays failed; retrying in a minute.';
    } finally {
      running = false;
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('relays').textContent = [...new Set([PRIMAL, ...SEARCH, ...SCAN, ...PROFILE])].join(' ');
    $('q').addEventListener('input', renderList);
    loadNames();
    render();
    refresh();
    setInterval(refresh, REFRESH_MS);
  });
})();
