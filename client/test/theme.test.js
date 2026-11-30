import assert from 'node:assert/strict';
import test from 'node:test';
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
