import { useCallback, useRef, useState } from 'react';
import { friendlyErrorMessage } from '../api.js';
import { loadHistoryPages } from '../feeds.js';

// History list with older-page loading, plus delete/clear mutations.
export function useHistory({
  api,
  activeUserId,
  refreshGeneration,
  setPageError,
  refreshSavedData,
  notify,
}) {
  const [history, setHistory] = useState([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyNextCursor, setHistoryNextCursor] = useState(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const historyLoadInFlight = useRef(false);
  const historyGeneration = useRef(0);
  const historyPageCount = useRef(1);

  const refreshHistory = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId || historyLoadInFlight.current) return;
    const requestGeneration = ++historyGeneration.current;
    const result = await loadHistoryPages(api, historyPageCount.current);
    if (activeUserId.current === requestUserId && historyGeneration.current === requestGeneration) {
      setHistory(result.occurrences);
      setHistoryNextCursor(result.next_cursor);
      setHistoryLoaded(true);
    }
  }, [api, activeUserId]);

  // Used by the combined data refresh: begin() claims a generation, apply() commits it.
  function beginHistoryRefresh() {
    return {
      request: ++historyGeneration.current,
      pageCount: historyPageCount.current,
    };
  }

  function applyHistoryRefresh(historyData, request) {
    if (historyGeneration.current === request) {
      setHistory(historyData.occurrences);
      setHistoryNextCursor(historyData.next_cursor);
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
    if (!window.confirm(`Delete this history entry for "${item.title}"? Its linked notifications will also be deleted. Any active missed task will remain in My tasks.`)) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    try {
      await api(`/tasks/history/${item.id}`, { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
      notify('History entry deleted.');
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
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
    setClearingHistory(true);
    try {
      await api('/tasks/history', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      historyPageCount.current = 1;
      await refreshSavedData();
      notify('History cleared.');
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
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
        setPageError(friendlyErrorMessage(error));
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
    refreshHistory,
    beginHistoryRefresh,
    applyHistoryRefresh,
    resetForActivation,
    clearHistoryData,
    deleteHistoryItem,
    clearHistory,
    loadOlderHistory,
  };
}
