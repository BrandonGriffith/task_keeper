export function readThemePreference(getStorage = () => window.localStorage) {
  try {
    return getStorage().getItem('theme');
  } catch (error) {
    console.error('Could not read saved theme preference.', error);
    return null;
  }
}

export function applyTheme(theme, getDocument = () => document) {
  const document = getDocument();
  const darkMode = theme === 'dark';
  document.documentElement.dataset.theme = darkMode ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', darkMode ? '#090a09' : '#f7f6f2');
}

export function saveThemePreference(theme, getStorage = () => window.localStorage) {
  try {
    getStorage().setItem('theme', theme);
  } catch (error) {
    console.error('Could not save theme preference.', error);
  }
}
