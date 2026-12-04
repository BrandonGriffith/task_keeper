import assert from 'node:assert/strict';
import test from 'node:test';
import { readUserEmailVisibility, saveUserEmailVisibility } from '../src/userPreferences.js';

test('email visibility defaults to shown and persists the selected value', () => {
  const savedValues = new Map();
  const getStorage = () => ({
    getItem: (key) => savedValues.get(key) ?? null,
    setItem: (key, value) => savedValues.set(key, value),
  });

  assert.equal(readUserEmailVisibility(getStorage), true);
  saveUserEmailVisibility(false, getStorage);
  assert.equal(readUserEmailVisibility(getStorage), false);
  saveUserEmailVisibility(true, getStorage);
  assert.equal(readUserEmailVisibility(getStorage), true);
});

test('unavailable storage is reported and does not break email visibility', () => {
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => errors.push(args);
  const getStorage = () => {
    throw new Error('Storage access denied');
  };

  try {
    assert.equal(readUserEmailVisibility(getStorage), true);
    assert.doesNotThrow(() => saveUserEmailVisibility(false, getStorage));
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(errors.length, 2);
  assert.match(errors[0][0], /read saved email visibility preference/);
  assert.match(errors[1][0], /save email visibility preference/);
});
