import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import {
  brandIconLabel,
  brandIconSource,
  brandIconStyles,
  nextBrandIcon,
  readBrandIcon,
  saveBrandIcon,
} from '../src/brandIcon.js';

test('clicking the logo cycles through every style and wraps around', () => {
  let id = 'metal';
  const seen = [];
  for (let step = 0; step < brandIconStyles.length; step += 1) {
    id = nextBrandIcon(id);
    seen.push(id);
  }
  assert.deepEqual(seen, ['clay', 'glass', 'gold-rim', 'metal']);
  assert.equal(nextBrandIcon('unknown'), 'metal');
});

test('logo style reads and writes through browser storage, ignoring bad values', () => {
  let saved = null;
  const getStorage = () => ({
    getItem: () => saved,
    setItem: (_key, value) => { saved = value; },
  });
  assert.equal(readBrandIcon(getStorage), 'metal');
  saveBrandIcon('glass', getStorage);
  assert.equal(readBrandIcon(getStorage), 'glass');
  saved = '../../etc/passwd';
  assert.equal(readBrandIcon(getStorage), 'metal');
  assert.equal(brandIconSource('../../etc/passwd'), '/brand-icons/metal.png');
  assert.equal(brandIconLabel('gold-rim'), 'Gold rim');
});

test('unavailable storage falls back to the default logo without throwing', () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  const getStorage = () => { throw new Error('Storage access denied'); };
  try {
    assert.equal(readBrandIcon(getStorage), 'metal');
    assert.doesNotThrow(() => saveBrandIcon('clay', getStorage));
  } finally {
    console.error = originalConsoleError;
  }
});

test('every logo style has an image in client/public/brand-icons', () => {
  for (const { id } of brandIconStyles) {
    assert.ok(existsSync(new URL(`../public${brandIconSource(id)}`, import.meta.url)), id);
  }
});
