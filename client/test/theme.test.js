import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { applyTheme, readThemePreference, saveThemePreference } from '../src/theme.js';

test('theme preference reads and writes through browser storage', () => {
  let savedTheme = 'light';
  const getStorage = () => ({
    getItem: () => savedTheme,
    setItem: (_key, value) => { savedTheme = value; },
  });

  assert.equal(readThemePreference(getStorage), 'light');
  saveThemePreference('dark', getStorage);
  assert.equal(savedTheme, 'dark');
});

test('unavailable browser storage falls back without breaking the theme', () => {
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => errors.push(args);
  const getStorage = () => {
    throw new Error('Storage access denied');
  };

  try {
    assert.equal(readThemePreference(getStorage), null);
    assert.doesNotThrow(() => saveThemePreference('dark', getStorage));
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(errors.length, 2);
  assert.match(errors[0][0], /read saved theme preference/);
  assert.match(errors[1][0], /save theme preference/);
});

test('applying a theme updates the document and browser theme color', () => {
  const themeColor = { setAttribute: (_name, value) => { themeColor.value = value; } };
  const document = {
    documentElement: { dataset: {} },
    querySelector: () => themeColor,
  };

  applyTheme('dark', () => document);
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(themeColor.value, '#090a09');

  applyTheme('light', () => document);
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(themeColor.value, '#f7f6f2');
});

function runThemeInit(saved) {
  const meta = { content: '', setAttribute(_name, value) { this.content = value; } };
  const documentElement = { dataset: {} };
  vm.runInNewContext(readFileSync(new URL('../public/theme-init.js', import.meta.url), 'utf8'), {
    window: { localStorage: { getItem: () => { if (saved instanceof Error) throw saved; return saved; } } },
    document: { documentElement, querySelector: () => meta },
  });
  return { theme: documentElement.dataset.theme, color: meta.content };
}

test('pre-paint theme script defaults to dark and honors a saved light theme', () => {
  assert.deepEqual(runThemeInit(null), { theme: 'dark', color: '#090a09' });
  assert.deepEqual(runThemeInit('light'), { theme: 'light', color: '#f7f6f2' });
  assert.deepEqual(runThemeInit(new Error('blocked')), { theme: 'dark', color: '#090a09' });
});
