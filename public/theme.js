// Apply the saved palette before the stylesheets paint the first screen.
(() => {
  const key = 'saldo-theme';
  const root = document.documentElement;
  const chrome = document.querySelector('meta[name="theme-color"]');

  function apply(value) {
    const light = value === 'light';
    root.dataset.theme = light ? 'light' : 'dark';
    chrome.content = light ? '#faf8fa' : '#12131d';
    document.getElementById('lightTheme')?.setAttribute('aria-pressed', String(light));
  }

  let saved;
  try { saved = localStorage.getItem(key); } catch { /* Storage can be disabled. */ }
  apply(saved);
  document.addEventListener('DOMContentLoaded', () => {
    const toggle = document.getElementById('lightTheme');
    toggle.setAttribute('aria-pressed', String(root.dataset.theme === 'light'));
    toggle.addEventListener('click', () => {
      apply(root.dataset.theme === 'light' ? 'dark' : 'light');
      try { localStorage.setItem(key, root.dataset.theme); } catch { /* Keep the selection for this page. */ }
    });
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
