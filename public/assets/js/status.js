// Home page live bits, all checked by the visitor's browser (no backend).
// Replaces the old :5252 link-status server.

const TIMEOUT_MS = 6000;

function setStatus(el, ok, text) {
  const dot = el.querySelector('.dot');
  dot.className = 'dot ' + (ok ? 'ok' : 'bad');
  el.querySelector('.st-text').textContent = text;
}

// data-nip11="https://host": a real NIP-11 read. Every host listed sends
// access-control-allow-origin: *, so a dead origin (Cloudflare 502/530)
// shows as down instead of looking "reachable".
// data-nip05="/.well-known/nostr.json": must parse and contain names.
async function check(el) {
  try {
    if (el.dataset.nip11) {
      const r = await fetch(el.dataset.nip11, {
        headers: { Accept: 'application/nostr+json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: 'no-store',
      });
      const info = r.ok ? await r.json() : null;
      if (!info || typeof info !== 'object') return setStatus(el, false, 'down');
      return setStatus(el, true, 'up');
    }
    if (el.dataset.nip05) {
      const r = await fetch(el.dataset.nip05, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store' });
      const json = r.ok ? await r.json() : null;
      const n = json && json.names ? Object.keys(json.names).length : 0;
      return setStatus(el, n > 0, n > 0 ? 'up' : 'down');
    }
  } catch (e) {
    setStatus(el, false, 'down');
  }
}

document.querySelectorAll('[data-nip11], [data-nip05]').forEach(check);

// "last push" dates from the public GitHub API (60 req/h per visitor IP is plenty).
// On any failure the date just stays hidden.
document.querySelectorAll('[data-repos]').forEach(async (el) => {
  try {
    const dates = await Promise.all(el.dataset.repos.split(' ').map(async (repo) => {
      const r = await fetch('https://api.github.com/repos/' + repo, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(repo + ' ' + r.status);
      return (await r.json()).pushed_at;
    }));
    const newest = dates.filter(Boolean).sort().pop();
    if (newest) {
      el.textContent = 'pushed ' + newest.slice(0, 10);
      el.hidden = false;
    }
  } catch (e) { /* leave hidden */ }
});

document.querySelectorAll('.wss').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(btn.textContent.trim());
      btn.classList.add('copied');
      setTimeout(() => btn.classList.remove('copied'), 1500);
    } catch (e) { /* clipboard blocked: the URL is still visible to copy by hand */ }
  });
});
