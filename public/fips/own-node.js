// "Run your own node": turn the stacked config panels into tabs.
// Without JS every panel stays visible, one under the other.
(function () {
  'use strict';
  var box = document.getElementById('ntabs');
  if (!box) return;
  var panels = Array.prototype.slice.call(box.querySelectorAll('.npanel'));
  if (panels.length < 2) return;
  var list = document.createElement('div');
  list.className = 'ntablist';
  list.setAttribute('role', 'tablist');
  list.setAttribute('aria-label', 'Example fips.yaml files');
  var tabs = panels.map(function (p, i) {
    var h = p.querySelector('h4');
    var b = document.createElement('button');
    b.type = 'button';
    b.id = p.id + '-tab';
    b.textContent = h ? h.textContent : 'Example ' + (i + 1);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', p.id);
    p.setAttribute('role', 'tabpanel');
    p.setAttribute('aria-labelledby', b.id);
    p.tabIndex = 0;
    list.appendChild(b);
    return b;
  });
  function select(i, focus) {
    tabs.forEach(function (b, j) {
      var on = i === j;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      panels[j].hidden = !on;
    });
    if (focus) tabs[i].focus();
  }
  tabs.forEach(function (b, i) {
    b.addEventListener('click', function () { select(i, false); });
    b.addEventListener('keydown', function (e) {
      var n = tabs.length, k = e.key, t = -1;
      if (k === 'ArrowRight') t = (i + 1) % n;
      else if (k === 'ArrowLeft') t = (i - 1 + n) % n;
      else if (k === 'Home') t = 0;
      else if (k === 'End') t = n - 1;
      if (t >= 0) { e.preventDefault(); select(t, true); }
    });
  });
  box.insertBefore(list, box.firstChild);
  box.classList.add('js');
  // A link to #node-home etc. opens that tab.
  var start = 0;
  panels.forEach(function (p, i) { if (location.hash === '#' + p.id) start = i; });
  select(start, false);
})();
