// Keeps keyboard focus useful after a list item disappears (archive, delete, restore).

// Picks which item should receive focus when `removedKey` leaves `keys`: the next one,
// else the previous one, else null (the caller then falls back to the page heading).
export function pickFocusKey(keys, removedKey) {
  const index = keys.indexOf(removedKey);
  if (index === -1) return null;
  return keys[index + 1] ?? keys[index - 1] ?? null;
}

// Call when the user triggers the action, before the list changes. Items carry
// data-focus-item="<id>"; siblings are read from the same parent element.
export function captureFocusTarget(trigger) {
  const item = trigger?.closest?.('[data-focus-item]');
  if (!item?.parentElement) return null;
  const keys = [...item.parentElement.children]
    .map((child) => child.dataset?.focusItem)
    .filter(Boolean);
  return {
    removedKey: item.dataset.focusItem,
    nextKey: pickFocusKey(keys, item.dataset.focusItem),
  };
}

function focusableIn(element) {
  return element.querySelector('button:not(:disabled), a[href], input, select, textarea') ?? element;
}

// Call after a successful action. Waits (a few frames) for the removed item to leave the DOM,
// then focuses the neighbouring item, or the page heading when the list is now empty.
// Leaves focus alone when the user has already moved it somewhere real.
export function restoreFocus(target, { attempts = 30 } = {}) {
  if (!target || typeof document === 'undefined') return;
  const tryFocus = (remaining) => {
    const removed = document.querySelector(`[data-focus-item="${CSS.escape(target.removedKey)}"]`);
    if (removed) {
      if (remaining > 0) window.requestAnimationFrame(() => tryFocus(remaining - 1));
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && document.contains(active)) return;
    const next = target.nextKey
      ? document.querySelector(`[data-focus-item="${CSS.escape(target.nextKey)}"]`)
      : null;
    if (next) {
      focusableIn(next).focus();
      return;
    }
    const heading = document.querySelector('main h1');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  };
  window.requestAnimationFrame(() => tryFocus(attempts));
}
