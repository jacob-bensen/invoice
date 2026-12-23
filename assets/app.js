// Shared behaviour for every page. Loaded with `defer`, before Alpine.
(function () {
  // Theme: 'light', 'dark', or unset to follow the system. The inline script
  // in head.ejs applies it before first paint; this handles the toggle.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    var root = document.documentElement;
    var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    try { localStorage.setItem('theme', next); } catch (_) { /* private mode */ }
  });

  // Keyboard: "/" focuses the page's search box, "n" starts a new invoice.
  document.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!document.body.classList.contains('app')) return;
    var t = e.target;
    if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (e.key === '/') {
      var search = document.querySelector('[data-page-search]');
      if (search) { e.preventDefault(); search.focus(); }
    } else if (e.key === 'n') {
      location.href = '/invoices/new';
    }
  });

  // Invoice and client lists: status tabs plus a search box, filtering rows
  // already on the page. The tab is kept in the URL hash so Back restores it.
  document.addEventListener('DOMContentLoaded', function () {
    var bar = document.querySelector('[data-invoice-filter]');
    if (!bar) return;
    var scope = bar.parentElement;
    var rows = [].slice.call(scope.querySelectorAll('tbody tr'));
    var tabs = [].slice.call(bar.querySelectorAll('[data-filter]'));
    var search = bar.querySelector('[data-page-search]');
    var empty = scope.querySelector('[data-filter-empty]');
    var status = 'all';

    function apply() {
      var words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      var shown = 0;
      rows.forEach(function (row) {
        var match = (status === 'all' || row.dataset.status === status) &&
          words.every(function (w) { return row.dataset.search.indexOf(w) !== -1; });
        row.hidden = !match;
        if (match) shown++;
      });
      tabs.forEach(function (t) { t.setAttribute('aria-pressed', String(t.dataset.filter === status)); });
      empty.classList.toggle('hidden', shown > 0);
    }
    function pick(next) {
      status = next;
      history.replaceState(null, '', status === 'all' ? location.pathname + location.search : '#' + status);
      apply();
    }
    tabs.forEach(function (t) { t.addEventListener('click', function () { pick(t.dataset.filter); }); });
    search.addEventListener('input', apply);
    scope.querySelector('[data-filter-reset]').addEventListener('click', function () { search.value = ''; pick('all'); });
    var fromHash = location.hash.slice(1);
    if (tabs.some(function (t) { return t.dataset.filter === fromHash; })) status = fromHash;
    apply();
  });
})();
