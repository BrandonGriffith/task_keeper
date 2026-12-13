import { useCallback, useEffect, useRef, useState } from 'react';
import { friendlyErrorMessage } from '../api.js';
import { keepIfSame } from '../lib/equality.js';

// Active and archived task lists, task search, and the archived-view restore effect.
export function useTasks({ api, activeUserId, setPageError, user, tab }) {
  const [tasks, setTasks] = useState([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [taskSearch, setTaskSearch] = useState('');
  const [archivedTasks, setArchivedTasks] = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [archivedError, setArchivedError] = useState(false);
  const taskGeneration = useRef(0);
  const archivedGeneration = useRef(0);
  const archivedRestoreRequested = useRef(false);

  // Resolves true when the response was applied, false when it was superseded.
  const refreshTasks = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return false;
    const requestGeneration = ++taskGeneration.current;
    const result = await api('/tasks');
    if (activeUserId.current !== requestUserId || taskGeneration.current !== requestGeneration) return false;
    setTasks(keepIfSame(result.tasks));
    setTasksLoaded(true);
    return true;
  }, [api, activeUserId]);

  async function openArchivedTasks() {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    setLoadingArchived(true);
    setArchivedError(false);
    try {
      const result = await api('/tasks?archived=true');
      if (activeUserId.current !== requestUserId) return;
      setArchivedTasks(result.tasks.map((task) => ({ ...task, archived: true })));
      setArchivedLoaded(true);
      setShowArchived(true);
    } catch (error) {
      if (activeUserId.current === requestUserId) {
        setArchivedError(true);
        setPageError(friendlyErrorMessage(error));
      }
    } finally {
      if (activeUserId.current === requestUserId) setLoadingArchived(false);
    }
  }

  // Quiet reload for an already visible archived list (no loading panel). Resolves true
  // when the response was applied, false when it was superseded.
  async function refreshArchivedTasks() {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return false;
    const requestGeneration = ++archivedGeneration.current;
    const result = await api('/tasks?archived=true');
    if (activeUserId.current !== requestUserId || archivedGeneration.current !== requestGeneration) return false;
    setArchivedTasks(keepIfSame(result.tasks.map((task) => ({ ...task, archived: true }))));
    setArchivedLoaded(true);
    return true;
  }

  useEffect(() => {
    if (!showArchived) {
      archivedRestoreRequested.current = false;
      return;
    }
    if (!user || tab !== 'tasks' || archivedLoaded || archivedRestoreRequested.current) return;
    archivedRestoreRequested.current = true;
    void openArchivedTasks();
    // openArchivedTasks is left out on purpose: it is recreated every render, and
    // archivedRestoreRequested already limits this to one request.
  }, [user, tab, showArchived, archivedLoaded]);

  // Used by the combined data refresh: begin() claims a generation, apply() commits it.
  function beginTaskRefresh() {
    return ++taskGeneration.current;
  }

  function applyTaskRefresh(taskData, request) {
    if (taskGeneration.current === request) {
      setTasks(keepIfSame(taskData.tasks));
      setTasksLoaded(true);
    }
  }

  function resetForActivation() {
    taskGeneration.current += 1;
    archivedGeneration.current += 1;
    setTasksLoaded(false);
    setArchivedError(false);
  }

  function clearTaskData() {
    setTasks([]);
    setTasksLoaded(false);
    setArchivedTasks([]);
    setArchivedLoaded(false);
    setArchivedError(false);
    setTaskSearch('');
    archivedGeneration.current += 1;
  }

  return {
    tasks,
    tasksLoaded,
    taskSearch,
    setTaskSearch,
    archivedTasks,
    setArchivedTasks,
    showArchived,
    setShowArchived,
    archivedLoaded,
    loadingArchived,
    archivedError,
    setLoadingArchived,
    refreshTasks,
    refreshArchivedTasks,
    openArchivedTasks,
    beginTaskRefresh,
    applyTaskRefresh,
    resetForActivation,
    clearTaskData,
  };
}
