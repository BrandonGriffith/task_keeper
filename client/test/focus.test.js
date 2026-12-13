import assert from 'node:assert/strict';
import test from 'node:test';
import { focusableIn, focusListKeys, pickFocusKey } from '../src/lib/focus.js';

test('pickFocusKey prefers the next item, then the previous, then nothing', () => {
  assert.equal(pickFocusKey(['a', 'b', 'c'], 'b'), 'c');
  assert.equal(pickFocusKey(['a', 'b', 'c'], 'c'), 'b');
  assert.equal(pickFocusKey(['a'], 'a'), null);
  assert.equal(pickFocusKey(['a'], 'x'), null);
});

// Minimal stand-ins for DOM elements: closest() walks parents, querySelectorAll() returns
// the [data-focus-item] descendants in document order.
function element({ focusItem, list = false, children = [] } = {}) {
  const node = { dataset: focusItem ? { focusItem } : {}, parentElement: null, list, children };
  for (const child of children) child.parentElement = node;
  node.closest = (selector) => {
    assert.equal(selector, '[data-focus-list]');
    for (let current = node; current; current = current.parentElement) {
      if (current.list) return current;
    }
    return null;
  };
  node.querySelectorAll = (selector) => {
    assert.equal(selector, '[data-focus-item]');
    const found = [];
    const walk = (current) => current.children.forEach((child) => {
      if (child.dataset.focusItem) found.push(child);
      walk(child);
    });
    walk(node);
    return found;
  };
  return node;
}

test('focusListKeys gathers items across groups inside a data-focus-list root', () => {
  const lastOfMonday = element({ focusItem: 'b' });
  const tuesday = element({ children: [element({ focusItem: 'c' })] });
  element({
    list: true,
    children: [
      element({ children: [element({ focusItem: 'a' }), lastOfMonday] }),
      tuesday,
    ],
  });
  const keys = focusListKeys(lastOfMonday);
  assert.deepEqual(keys, ['a', 'b', 'c']);
  // The last item of a day now has the next day's first item as its neighbour.
  assert.equal(pickFocusKey(keys, 'b'), 'c');
});

test('focusListKeys falls back to the item siblings without a list root', () => {
  const middle = element({ focusItem: 'y' });
  element({ children: [element({ focusItem: 'x' }), element(), middle, element({ focusItem: 'z' })] });
  assert.deepEqual(focusListKeys(middle), ['x', 'y', 'z']);
  assert.deepEqual(focusListKeys(null), []);
});

test('focusableIn makes an item focusable when none of its controls can take focus', () => {
  const item = { tabIndex: 0, querySelector: () => null, hasAttribute: () => false };
  assert.equal(focusableIn(item), item);
  assert.equal(item.tabIndex, -1);

  const button = {};
  const withControl = { querySelector: () => button, hasAttribute: () => false };
  assert.equal(focusableIn(withControl), button);

  const kept = { tabIndex: 0, querySelector: () => null, hasAttribute: () => true };
  assert.equal(focusableIn(kept), kept);
  assert.equal(kept.tabIndex, 0);
});
