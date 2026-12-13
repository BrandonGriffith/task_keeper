// Keeps keyboard focus useful after a list item disappears (archive, delete, restore).

// Picks which item should receive focus when `removedKey` leaves `keys`: the next one,
// else the previous one, else null (the caller then falls back to the page heading).
export function pickFocusKey(keys, removedKey) {
  const index = keys.indexOf(removedKey);
  if (index === -1) return null;
  return keys[index + 1] ?? keys[index - 1] ?? null;
}

// Keys of the items in `item`'s list, in page order. A list whose items sit in separate
// groups (the Agenda's day sections) marks its root with data-focus-list, so the last
// item of one group still has the first item of the next group as its neighbour.
// Without a marked root, the item's parent element is the list.
export function focusListKeys(item) {
  const root = item?.closest?.('[data-focus-list]') ?? item?.parentElement;
  if (!root) return [];
  return [...root.querySelectorAll('[data-focus-item]')]
    .map((element) => element.dataset?.focusItem)
    .filter(Boolean);
}

// Call when the user triggers the action, before the list changes. Items carry
// data-focus-item="<id>"; neighbours come from focusListKeys.
// preferSelector names a control inside the item to focus if the item stays on screen
// (for example a notification's Delete button once Mark as read is disabled).
export function captureFocusTarget(trigger, { preferSelector = null } = {}) {
  const item = trigger?.closest?.('[data-focus-item]');
  if (!item?.parentElement) return null;
  const keys = focusListKeys(item);
  return {
    removedKey: item.dataset.focusItem,
    nextKey: pickFocusKey(keys, item.dataset.focusItem),
    trigger,
    preferSelector,
  };
}

// The item's first usable control, else the item itself made programmatically focusable
// (an upcoming item whose buttons are all disabled would otherwise drop focus to the body).
export function focusableIn(element) {
  const control = element.querySelector('button:not(:disabled), a[href], input, select, textarea');
  if (control) return control;
  if (!element.hasAttribute('tabindex')) element.tabIndex = -1;
  return element;
}

// Focus counts as lost when it fell back to the page body, left the document, or sits on
// a control that has been disabled (a running action disables its buttons).
function focusLost() {
  const active = document.activeElement;
  return !active || active === document.body || !document.contains(active) || active.disabled === true;
}

function enabled(element) {
  return element?.isConnected && !element.disabled ? element : null;
}

function focusHeading() {
  const heading = document.querySelector('main h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
}

// Call after a successful action. Waits (a few frames) for the removed item to leave the DOM,
// then focuses the neighbouring item, or the page heading when the list is now empty. When
// the item stays (a completed recurring task, a snoozed reminder, a read notification),
// focus returns to the preferred control or the triggering button inside it.
// Leaves focus alone when the user has already moved it somewhere real.
export function restoreFocus(target, { attempts = 30, settleFrames = 3 } = {}) {
  if (!target || typeof document === 'undefined') return;
  const tryFocus = (remaining) => {
    const item = document.querySelector(`[data-focus-item="${CSS.escape(target.removedKey)}"]`);
    if (item) {
      if (focusLost()) {
        const preferred = target.preferSelector ? enabled(item.querySelector(target.preferSelector)) : null;
        const trigger = item.contains(target.trigger) ? enabled(target.trigger) : null;
        const control = preferred ?? trigger;
        if (control) {
          control.focus();
          return;
        }
        // The item has had time to leave; it is staying, so focus something inside it.
        if (remaining <= attempts - settleFrames) {
          focusableIn(item).focus();
          return;
        }
      }
      if (remaining > 0) window.requestAnimationFrame(() => tryFocus(remaining - 1));
      return;
    }
    if (!focusLost()) return;
    const next = target.nextKey
      ? document.querySelector(`[data-focus-item="${CSS.escape(target.nextKey)}"]`)
      : null;
    if (next) {
      focusableIn(next).focus();
      return;
    }
    focusHeading();
  };
  window.requestAnimationFrame(() => tryFocus(attempts));
}

// After clearing a whole list, its Clear button disappears; move focus to the page heading
// unless the user has already put it somewhere else.
export function focusHeadingIfLost() {
  if (typeof document === 'undefined') return;
  window.requestAnimationFrame(() => {
    if (focusLost()) focusHeading();
  });
}
