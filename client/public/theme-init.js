// Runs before first paint (external file so it works under script-src 'self').
// Keep the colors in sync with applyTheme() in src/theme.js.
(function () {
  var theme = 'dark';
  try {
    if (window.localStorage.getItem('theme') === 'light') theme = 'light';
  } catch (error) {
    // Storage can be unavailable; fall back to the dark default.
  }
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#090a09' : '#f7f6f2');
})();
