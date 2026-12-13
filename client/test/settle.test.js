import assert from 'node:assert/strict';
import test from 'node:test';
import { applySettled } from '../src/lib/settle.js';

test('applySettled applies successful loads and rethrows the first failure', async () => {
  const applied = [];
  const boom = new Error('boom');
  await assert.rejects(applySettled([
    { request: Promise.resolve('a'), apply: (value) => applied.push(value) },
    { request: Promise.reject(boom), apply: () => applied.push('never') },
    { request: Promise.resolve('c'), apply: (value) => applied.push(value) },
  ]), boom);
  assert.deepEqual(applied, ['a', 'c']);
});

test('applySettled applies nothing and stays quiet when the result is stale', async () => {
  const applied = [];
  await applySettled([
    { request: Promise.resolve('a'), apply: (value) => applied.push(value) },
    { request: Promise.reject(new Error('late')), apply: () => {} },
  ], () => false);
  assert.deepEqual(applied, []);
});
