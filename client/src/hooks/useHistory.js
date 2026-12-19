import { useCallback, useRef, useState } from 'react';
import { friendlyErrorMessage } from '../api.js';
import { loadHistoryPages } from '../feeds.js';
import { captureFocusTarget, focusHeadingIfLost, restoreFocus } from '../lib/focus.js';
import { keepIfSame, sameData } from '../lib/equality.js';

// Decides whether the History poll must reload the full list. History that has never
// loaded is always reloaded, so an empty first page still marks it loaded; otherwise
// only a newest page that differs from what is shown triggers a reload.
export function historyPollNeedsReload({ loaded, shown, shownNextCursor, firstPage }) {
  if (!loaded) return true;
  const shownFirstPage = shown.slice(0, firstPage.occurrences.length);
  const unchanged = sameData(shownFirstPage, firstPage.occurrences)
    && (shown.length > firstPage.occurrences.length || sameData(firstPage.next_cursor, shownNextCursor));
  return !unchanged;
}

// History list with older-page loading, plus delete/clear mutations.
export function useHistory({
  api,
  activeUserId,
  refreshGeneration,
  showActionError,
  clearActionError,
  refreshSavedData,
  notify,
}) {
  const [history, setHistory] = useState([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyNextCursor, setHistoryNextCursor] = useState(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  // Entry ids whose delete request is running: the ref blocks re-entry before React
  // re-renders, the state disables the matching button.
  const pendingDeleteIds = useRef(new Set());
  const [pendingHistoryIds, setPendingHistoryIds] = useState(() => new Set());
  const historyLoadInFlight = useRef(false);
  const historyGeneration = useRef(0);
  const historyPageCount = useRef(1);
  const historyNextCursorRef = useRef(null);
  historyNextCursorRef.current = historyNextCursor;

  // Resolves true when the response was applied, false when it was skipped or superseded.
  const refreshHistory = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId || historyLoadInFlight.current) return false;
    const requestGeneration = ++historyGeneration.current;
    const result = await loadHistoryPages(api, historyPageCount.current);
    if (activeUserId.current !== requestUserId || historyGeneration.current !== requestGeneration) return false;
    setHistory(keepIfSame(result.occurrences));
    setHistoryNextCursor(keepIfSame(result.next_cursor));
    setHistoryLoaded(true);
    return true;
  }, [api, activeUserId]);

  // Light poll for the open History tab: fetch only the newest page and reload the full
  // list (every page already shown) only when that page differs from what is on screen.
  // Resolves true when the shown list is confirmed current (reloaded or unchanged), false
  // when the poll was skipped or superseded.
  const historyRef = useRef(history);
  historyRef.current = history;
  const historyLoadedRef = useRef(historyLoaded);
  historyLoadedRef.current = historyLoaded;
  const pollHistory = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId || historyLoadInFlight.current) return false;
    const observedGeneration = historyGeneration.current;
    const first = await loadHistoryPages(api, 1);
    if (activeUserId.current !== requestUserId || historyGeneration.current !== observedGeneration) return false;
    if (!historyPollNeedsReload({
      loaded: historyLoadedRef.current,
      shown: historyRef.current,
      shownNextCursor: historyNextCursorRef.current,
      firstPage: first,
    })) {
      return true;
    }
    return refreshHistory();
  }, [api, activeUserId, refreshHistory]);

  // Used by the combined data refresh: begin() claims a generation, apply() commits it.
  function beginHistoryRefresh() {
    return {
      request: ++historyGeneration.current,
      pageCount: historyPageCount.current,
    };
  }

  function applyHistoryRefresh(historyData, request) {
    if (historyGeneration.current === request) {
      setHistory(keepIfSame(historyData.occurrences));
      setHistoryNextCursor(keepIfSame(historyData.next_cursor));
      setHistoryLoaded(true);
    }
  }

  function resetForActivation() {
    historyGeneration.current += 1;
    historyPageCount.current = 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    setHistoryLoaded(false);
  }

  function clearHistoryData() {
    setHistory([]);
    setHistoryLoaded(false);
    setHistoryNextCursor(null);
  }

  async function deleteHistoryItem(item) {
    if (pendingDeleteIds.current.has(item.id)) return;
    if (!window.confirm(`Delete this history entry for "${item.title}"? Its linked notifications will also be deleted. Any active missed task will remain in My tasks.`)) {
      return;
    }
    if (pendingDeleteIds.current.has(item.id)) return;
    const focusTarget = captureFocusTarget(document.activeElement);
    const requestUserId = activeUserId.current;
    clearActionError();
    pendingDeleteIds.current.add(item.id);
    setPendingHistoryIds(new Set(pendingDeleteIds.current));
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    try {
      await api(`/tasks/history/${item.id}`, { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      if (await refreshSavedData()) notify('History entry deleted.');
      restoreFocus(focusTarget);
    } catch (error) {
      if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
    } finally {
      pendingDeleteIds.current.delete(item.id);
      setPendingHistoryIds(new Set(pendingDeleteIds.current));
    }
  }

  async function clearHistory() {
    if (!window.confirm('Clear all completed and missed history entries? Active missed tasks will remain in My tasks. Linked notifications and delivery records will also be deleted. This cannot be undone.')) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    clearActionError();
    setClearingHistory(true);
    try {
      await api('/tasks/history', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      historyPageCount.current = 1;
      if (await refreshSavedData()) notify('History cleared.');
      focusHeadingIfLost();
    } catch (error) {
      if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
    } finally {
      setClearingHistory(false);
    }
  }

  async function loadOlderHistory() {
    if (historyNextCursor === null || historyLoadInFlight.current) return;
    const requestUserId = activeUserId.current;
    const requestGeneration = ++historyGeneration.current;
    const request = {};
    historyLoadInFlight.current = request;
    clearActionError();
    setLoadingOlderHistory(true);
    try {
      const query = new URLSearchParams({
        limit: '100',
        before_due_at: historyNextCursor.due_at,
        before_id: historyNextCursor.id,
      });
      const page = await api(`/tasks/history?${query}`);
      if (activeUserId.current !== requestUserId || historyGeneration.current !== requestGeneration) return;
      setHistory((items) => [...items, ...page.occurrences]);
      setHistoryNextCursor(page.next_cursor);
      historyPageCount.current += 1;
    } catch (error) {
      if (activeUserId.current === requestUserId && historyGeneration.current === requestGeneration) {
        showActionError(friendlyErrorMessage(error));
      }
    } finally {
      if (historyLoadInFlight.current === request) {
        historyLoadInFlight.current = false;
        setLoadingOlderHistory(false);
      }
    }
  }

  return {
    history,
    historyLoaded,
    historyNextCursor,
    loadingOlderHistory,
    clearingHistory,
    pendingHistoryIds,
    refreshHistory,
    pollHistory,
    beginHistoryRefresh,
    applyHistoryRefresh,
    resetForActivation,
    clearHistoryData,
    deleteHistoryItem,
    clearHistory,
    loadOlderHistory,
  };
}
