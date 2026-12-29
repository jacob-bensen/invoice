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

  // Menus built on <details data-menu> close on Escape or a click elsewhere.
  function closeMenus(except) {
    document.querySelectorAll('details[data-menu][open]').forEach(function (menu) {
      if (menu !== except) menu.open = false;
    });
  }
  document.addEventListener('click', function (e) { closeMenus(e.target.closest('details[data-menu]')); });
  document.addEventListener('keydown', function (e) {
    var menu = e.key === 'Escape' && document.querySelector('details[data-menu][open]');
    if (menu) { menu.open = false; menu.querySelector('summary').focus(); }
  });

  // A second click on a submit button must not create a second invoice.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (e.defaultPrevented || form.method !== 'post') return;
    if (form.dataset.sending) { e.preventDefault(); return; }
    form.dataset.sending = 'true';
    delete form.dataset.changed;
  });
  // Coming back with the Back button shows the page as it was left.
  window.addEventListener('pageshow', function () {
    document.querySelectorAll('form[data-sending]').forEach(function (f) { delete f.dataset.sending; });
  });

  // Forms marked data-guard ask before losing what was typed.
  document.addEventListener('input', function (e) {
    var form = e.target.closest('form[data-guard]');
    if (form) form.dataset.changed = 'true';
  });
  window.addEventListener('beforeunload', function (e) {
    if (document.querySelector('form[data-changed]')) e.preventDefault();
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
