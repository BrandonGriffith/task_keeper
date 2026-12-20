import { captureFocusTarget, focusHeadingIfLost, restoreFocus } from './lib/focus.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { friendlyErrorMessage, refreshAfterMutation, savedButNotLoadedMessage } from './api.js';
import { loadHistoryPages, loadNotificationPages } from './feeds.js';
import { applyTheme, readThemePreference, saveThemePreference } from './theme.js';
import { readUserEmailVisibility, saveUserEmailVisibility } from './userPreferences.js';
import { readViewPreference, saveViewPreference } from './viewPreferences.js';
import { useAuthSession } from './hooks/useAuthSession.js';
import { useAgenda } from './hooks/useAgenda.js';
import { useCalendar } from './hooks/useCalendar.js';
import { useHistory } from './hooks/useHistory.js';
import { useNotifications } from './hooks/useNotifications.js';
import { useTasks } from './hooks/useTasks.js';
import { useNow } from './hooks/useNow.js';
import { currentCalendarMonth } from './calendarDates.js';
import { applySettled } from './lib/settle.js';

import {
  notificationDateFormatter,
  filterTasksByQuery,
  formatDue,
  historyOutcome,
  localCalendarDate,
  localMonthString,
  snoozeMessage,
} from './lib/format.js';

import { AgendaView } from './components/AgendaView.jsx';
import { CalendarView, CalendarDayView } from './components/CalendarView.jsx';
import { TaskCard } from './components/TaskCard.jsx';
import { TaskForm, hasUnsavedChanges, clampNewDueDate, newTaskDueDateTime } from './components/TaskForm.jsx';
import { AuthScreen } from './components/AuthScreen.jsx';
import { BrandMark } from './components/BrandMark.jsx';
import { brandIconLabel, nextBrandIcon, readBrandIcon, saveBrandIcon } from './brandIcon.js';
import { NotificationSettings } from './components/NotificationSettings.jsx';
import { ThemeFooter } from './components/ThemeFooter.jsx';
import { SnoozeHistory } from './components/SnoozeHistory.jsx';
import { reminderTaskActions, visibleNotifications } from './feeds.js';

export { filterTasksByQuery, hasUnsavedChanges, clampNewDueDate, newTaskDueDateTime };
export { AgendaView, CalendarView, CalendarDayView, SnoozeHistory, TaskCard, TaskForm };

function currentPageDetails(tab, agendaSection, showArchived) {
  if (tab === 'tasks') {
    return showArchived
      ? { label: 'Archived tasks', symbol: '▤', tone: 'archived' }
      : { label: 'My tasks', symbol: '○', tone: 'tasks' };
  }
  if (tab === 'agenda') {
    return agendaSection === 'calendar'
      ? { label: 'Calendar', symbol: '▦', tone: 'calendar' }
      : { label: 'Agenda', symbol: '▦', tone: 'agenda' };
  }
  if (tab === 'history') return { label: 'History', symbol: '↺', tone: 'history' };
  return { label: 'Notifications', symbol: '♧', tone: 'notifications' };
}

export default function App() {
  const [notificationFilter, setNotificationFilter] = useState('all');
  const [showUserEmail, setShowUserEmail] = useState(() => readUserEmailVisibility());
  const [brandIcon, setBrandIcon] = useState(() => readBrandIcon());
  const [darkMode, setDarkMode] = useState(() => {
    const savedTheme = readThemePreference();
    return savedTheme === null || savedTheme === 'dark';
  });
  const now = useNow();
  const [tab, setTab] = useState('tasks');
  const [agendaSection, setAgendaSection] = useState('agenda');
  const [modalTask, setModalTask] = useState(undefined);
  const [newTaskDefaults, setNewTaskDefaults] = useState(null);
  // True once the user picks a Calendar day (day button or Today) in this session. A day
  // restored from the saved view after a reload does not take focus from the page.
  const [calendarDayChosen, setCalendarDayChosen] = useState(false);
  const [agendaError, setAgendaError] = useState(false);
  const [calendarError, setCalendarError] = useState(false);
  const [calendarRefreshing, setCalendarRefreshing] = useState(false);
  const [viewRetry, setViewRetry] = useState(0);
  const [dataError, setDataError] = useState(false);
  const [dataRetry, setDataRetry] = useState(0);
  // Keys (occurrence or task ids) whose action request is running. The ref blocks a
  // double-tap before React re-renders; the state disables the matching buttons.
  const pendingActionKeys = useRef(new Set());
  const [pendingActions, setPendingActions] = useState(() => new Set());
  const {
    user,
    authChecked,
    pageError,
    setPageError,
    startupRetryable,
    activeUserId,
    sessionGeneration,
    refreshGeneration,
    api,
    signOut,
    handleSignedIn,
    retryStartup,
  } = useAuthSession({ resetForActivation, clearForSignOut });

  // A failed action's alert is cleared when the next action starts (other alerts are left alone).
  const actionErrorMessage = useRef('');
  const showActionError = useCallback((message) => {
    actionErrorMessage.current = message;
    setPageError(message);
  }, [setPageError]);
  const clearActionError = useCallback(() => {
    const message = actionErrorMessage.current;
    if (!message) return;
    actionErrorMessage.current = '';
    setPageError((current) => (current === message ? '' : current));
  }, [setPageError]);

  // Hoisted function declarations: they run only after the slice hooks below have rendered.
  function resetForActivation(nextUser) {
    resetHistoryForActivation();
    resetTasksForActivation();
    resetAgendaForActivation();
    resetCalendarForActivation();
    resetNotificationsForActivation();
    if (nextUser) {
      const saved = readViewPreference(nextUser.id);
      setTab(saved.tab);
      setAgendaSection(saved.agendaSection);
      if (saved.calendarMonth) {
        const [year, month] = saved.calendarMonth.split('-').map(Number);
        setCalendarMonth(localCalendarDate(year, month - 1, 1));
      } else {
        setCalendarMonth(currentCalendarMonth());
      }
      setCalendarSelectedDate(saved.calendarSelectedDate);
      setCalendarDayChosen(false);
      setShowArchived(saved.showArchived);
      setLoadingArchived(saved.showArchived && saved.tab === 'tasks');
    }
  }

  function clearForSignOut() {
    clearTaskData();
    clearAgendaData();
    clearHistoryData();
    clearNotificationData();
    setModalTask(undefined);
    setShowArchived(false);
    setLoadingArchived(false);
    setAgendaSection('agenda');
    setTab('tasks');
    setCalendarSelectedDate(null);
    setCalendarMonth(currentCalendarMonth());
  }

  useLayoutEffect(() => {
    applyTheme(darkMode ? 'dark' : 'light');
    saveThemePreference(darkMode ? 'dark' : 'light');
  }, [darkMode]);

  // Counts running combined refreshes. The notification poll and the open-view refresh
  // stand aside while one runs, so they neither discard its results by claiming newer
  // generations nor fetch the same data (settings included) a second time.
  const dataRefreshInFlight = useRef(0);
  const refreshData = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++refreshGeneration.current;
    const historyRefresh = beginHistoryRefresh();
    const taskRequest = beginTaskRefresh();
    const notificationRefresh = beginNotificationRefresh();
    dataRefreshInFlight.current += 1;
    // Each slice is applied on its own, so one failed request leaves only that slice
    // unloaded (its Retry panel) instead of discarding everything.
    try {
      await applySettled([
        { request: api('/tasks'), apply: (data) => applyTaskRefresh(data, taskRequest) },
        {
          request: loadHistoryPages(api, historyRefresh.pageCount, historyRefresh.status),
          apply: (data) => applyHistoryRefresh(data, historyRefresh.request),
        },
        {
          request: loadNotificationPages(api, { pageCount: notificationRefresh.pageCount }),
          apply: (data) => applyNotificationRefresh(data, notificationRefresh.request),
        },
        { request: api('/settings/notifications'), apply: (data) => setSettings(data) },
      ], () => activeUserId.current === requestUserId && refreshGeneration.current === requestGeneration);
    } finally {
      dataRefreshInFlight.current -= 1;
    }
    // Only api is a dependency on purpose: the slice helpers are recreated every
    // render, and the generation counters above already reject stale results.
  }, [api]);

  const {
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
    resetForActivation: resetTasksForActivation,
    clearTaskData,
  } = useTasks({ api, activeUserId, showActionError, clearActionError, user, tab });

  const {
    agenda,
    agendaLoaded,
    refreshAgenda,
    resetForActivation: resetAgendaForActivation,
    clearAgendaData,
  } = useAgenda({ api, activeUserId });

  const {
    calendarMonth,
    setCalendarMonth,
    calendarSelectedDate,
    setCalendarSelectedDate,
    calendarOccurrences,
    calendarLoaded,
    calendarRangeKey,
    calendarLoadedKey,
    refreshCalendar,
    resetForActivation: resetCalendarForActivation,
  } = useCalendar({ api, activeUserId });

  const {
    history,
    historyFilter,
    changeHistoryFilter,
    historyLoaded,
    historyNextCursor,
    loadingOlderHistory,
    clearingHistory,
    pendingHistoryIds,
    pollHistory,
    beginHistoryRefresh,
    applyHistoryRefresh,
    resetForActivation: resetHistoryForActivation,
    clearHistoryData,
    deleteHistoryItem,
    clearHistory,
    loadOlderHistory,
  } = useHistory({
    api,
    activeUserId,
    refreshGeneration,
    showActionError,
    clearActionError,
    refreshSavedData,
    notify: (message) => notify(message),
    onViewLoaded: () => {
      setDataError(false);
      clearLoadError();
    },
    onViewLoadFailed: () => setDataError(true),
  });

  const {
    notifications,
    notificationsLoaded,
    unreadCount,
    notificationNextCursor,
    loadingOlderNotifications,
    settings,
    settingsBusy,
    settingsNotice,
    clearingNotifications,
    pendingNotificationIds,
    browserPermission,
    browserAlertsReady,
    backgroundPushReady,
    toast,
    online,
    notify,
    setSettings,
    resetForActivation: resetNotificationsForActivation,
    clearNotificationData,
    beginNotificationRefresh,
    applyNotificationRefresh,
    updatePreferences,
    enableBrowserNotifications,
    enableBackgroundPush,
    disableBackgroundPush,
    markRead,
    markAllRead,
    deleteNotification,
    clearNotifications,
    loadOlderNotifications,
  } = useNotifications({
    api,
    user,
    activeUserId,
    sessionGeneration,
    refreshGeneration,
    dataRefreshInFlight,
    showActionError,
    clearActionError,
    tab,
    agendaSection,
    pageLabel: currentPageDetails(tab, agendaSection, showArchived).label,
    refreshTasks,
    tasksLoaded,
    historyLoaded,
    showArchived,
    archivedLoaded,
    refreshArchivedTasks,
    pollHistory,
    refreshAgenda,
    refreshCalendar,
    refreshSavedData,
    onViewLoaded: () => {
      setDataError(false);
      clearLoadError();
    },
    // A failed reload of a view that has no data yet brings back its Retry panel.
    onViewLoadFailed: () => setDataError(true),
  });

  // A load failure's alert is cleared once a later load succeeds (other alerts are left alone).
  const loadErrorMessage = useRef('');
  const showLoadError = useCallback((message) => {
    loadErrorMessage.current = message;
    setPageError(message);
  }, [setPageError]);
  const clearLoadError = useCallback(() => {
    const message = loadErrorMessage.current;
    if (!message) return;
    loadErrorMessage.current = '';
    setPageError((current) => (current === message ? '' : current));
  }, [setPageError]);

  useEffect(() => {
    if (!user) return;
    const requestUserId = user.id;
    setDataError(false);
    refreshData().then(() => {
      if (activeUserId.current === requestUserId) clearLoadError();
    }, (error) => {
      if (activeUserId.current !== requestUserId) return;
      setDataError(true);
      showLoadError(friendlyErrorMessage(error));
    });
  }, [user, refreshData, activeUserId, dataRetry, showLoadError, clearLoadError]);

  useEffect(() => {
    if (!user || tab !== 'agenda') return undefined;
    const requestUserId = user.id;
    let cancelled = false;
    const isCalendar = agendaSection === 'calendar';
    const setError = isCalendar ? setCalendarError : setAgendaError;
    setError(false);
    if (isCalendar) setCalendarRefreshing(true);
    const request = isCalendar ? refreshCalendar() : refreshAgenda();
    // A superseded load (view switched or retried) must not report its outcome.
    request.then(() => {
      if (!cancelled && activeUserId.current === requestUserId) clearLoadError();
    }, (error) => {
      if (cancelled || activeUserId.current !== requestUserId) return;
      setError(true);
      showLoadError(friendlyErrorMessage(error));
    }).finally(() => {
      if (isCalendar && !cancelled) setCalendarRefreshing(false);
    });
    return () => { cancelled = true; };
  }, [user, tab, agendaSection, refreshAgenda, refreshCalendar, viewRetry, activeUserId, showLoadError, clearLoadError]);

  // Move focus to the page heading when the user switches pages (not on first load), so
  // keyboard and screen reader users land on the new content.
  const focusedPageKey = useRef(null);
  useEffect(() => {
    if (!user) {
      focusedPageKey.current = null;
      return;
    }
    const key = `${tab}|${agendaSection}`;
    const previous = focusedPageKey.current;
    focusedPageKey.current = key;
    if (previous !== null && previous !== key) document.querySelector('.main-area h1')?.focus();
  }, [user, tab, agendaSection]);

  const pageAlertRef = useRef(null);
  // The alert sits at the top of the page. When the user has scrolled past it, repeat the
  // friendly message in the toast so a failed action is never silent.
  useEffect(() => {
    if (!user || !pageError) return;
    const rect = pageAlertRef.current?.getBoundingClientRect();
    if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) notify(pageError);
    // notify is recreated every render; the alert text is the only trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, pageError]);

  useEffect(() => {
    if (!user) return;
    saveViewPreference(user.id, {
      tab,
      agendaSection,
      calendarMonth: localMonthString(calendarMonth),
      calendarSelectedDate,
      showArchived,
    });
  }, [user, tab, agendaSection, calendarMonth, calendarSelectedDate, showArchived]);

  // Where focus should go if the control that opened the task form is gone once the
  // saved data reloads (for example an edited task that moved off the open Calendar day).
  const taskModalOpener = useRef(null);

  function openNewTask(defaults = null) {
    taskModalOpener.current = captureFocusTarget(document.activeElement);
    setNewTaskDefaults(defaults);
    setModalTask(null);
  }

  function openEditTask(task) {
    taskModalOpener.current = captureFocusTarget(document.activeElement);
    setModalTask(task);
  }

  // Reloads data after a successful change. Resolves true when everything reloaded; on
  // failure it shows the "saved, but not loaded" warning and resolves false so callers
  // skip their success toast instead of contradicting it.
  // quiet skips the "saved but not loaded" message, for reloads after a failed action.
  async function refreshSavedData({ quiet = false } = {}) {
    const requestUserId = activeUserId.current;
    let refreshed = true;
    const reportRefreshFailure = (error) => {
      refreshed = false;
      if (!quiet && activeUserId.current === requestUserId) {
        console.error('Could not refresh data after a successful change.', error);
        showActionError(savedButNotLoadedMessage);
      }
    };
    await refreshAfterMutation(refreshData, reportRefreshFailure);
    if (tab === 'agenda') {
      const refresh = agendaSection === 'calendar' ? refreshCalendar : refreshAgenda;
      await refreshAfterMutation(refresh, reportRefreshFailure);
    } else if (tab === 'tasks' && showArchived) {
      await refreshAfterMutation(refreshArchivedTasks, reportRefreshFailure);
    }
    return refreshed;
  }

  // Rejects only when the save itself fails, so the form stays open with its error. Once
  // the save succeeds the form closes right away; the reload and confirmation follow in
  // the background (a failed reload shows the "saved, but not loaded" warning).
  async function saveTask(payload) {
    clearActionError();
    const editing = Boolean(modalTask?.id);
    const requestUserId = activeUserId.current;
    const opener = taskModalOpener.current;
    await api(editing ? `/tasks/${modalTask.id}` : '/tasks', {
      method: editing ? 'PATCH' : 'POST',
      body: JSON.stringify(payload),
    });
    void refreshSavedData().then((refreshed) => {
      if (activeUserId.current !== requestUserId) return;
      if (refreshed) notify(editing ? 'Task updated.' : 'Task added.');
      // The form returns focus to its opener; if that left the page, use a neighbour or the heading.
      if (opener) restoreFocus(opener);
      else focusHeadingIfLost();
    });
  }

  // Runs a task action for the signed-in user: call the API, refresh, then
  // confirm. successMessage may be a function of the API result. Errors are shown only if
  // the same user is still signed in.
  async function runTaskAction(key, request, successMessage, onSuccess = () => {}, focusTarget = null) {
    if (pendingActionKeys.current.has(key)) return;
    pendingActionKeys.current.add(key);
    setPendingActions(new Set(pendingActionKeys.current));
    const requestUserId = activeUserId.current;
    clearActionError();
    try {
      const result = await request();
      onSuccess();
      if (await refreshSavedData()) {
        notify(typeof successMessage === 'function' ? successMessage(result) : successMessage);
      }
      restoreFocus(focusTarget);
    } catch (error) {
      if (activeUserId.current !== requestUserId) return;
      // 404 or 409 means the card is out of date (for example, the task was completed on
      // another device), so reload it rather than leave the stale buttons in place.
      if (error?.status === 404 || error?.status === 409) {
        await refreshSavedData({ quiet: true });
        if (activeUserId.current !== requestUserId) return;
      }
      showActionError(friendlyErrorMessage(error));
    } finally {
      pendingActionKeys.current.delete(key);
      setPendingActions(new Set(pendingActionKeys.current));
    }
  }

  function removeArchivedTask(id) {
    setArchivedTasks((items) => items.filter((task) => task.id !== id));
  }

  function completeOccurrence(id) {
    if (pendingActionKeys.current.has(id)) return undefined;
    const focusTarget = captureFocusTarget(document.activeElement);
    return runTaskAction(
      id,
      () => api(`/tasks/occurrences/${id}/complete`, { method: 'POST', body: '{}' }),
      'Nice work. That occurrence is complete.',
      undefined,
      focusTarget,
    );
  }

  function snoozeOccurrence(id) {
    if (pendingActionKeys.current.has(id)) return undefined;
    const focusTarget = captureFocusTarget(document.activeElement);
    return runTaskAction(
      id,
      () => api(`/tasks/occurrences/${id}/snooze`, { method: 'POST', body: '{}' }),
      (result) => snoozeMessage(result?.occurrence?.snoozed_until),
      undefined,
      focusTarget,
    );
  }

  function archiveTask(id) {
    if (pendingActionKeys.current.has(id)) return undefined;
    const focusTarget = captureFocusTarget(document.activeElement);
    if (!window.confirm('Archive this task? Its history will be kept.')) return undefined;
    return runTaskAction(
      id,
      () => api(`/tasks/${id}`, { method: 'DELETE' }),
      'Task archived. Its history is still available.',
      undefined,
      focusTarget,
    );
  }

  function restoreTask(id) {
    const focusTarget = captureFocusTarget(document.activeElement);
    return runTaskAction(
      id,
      () => api(`/tasks/${id}/restore`, { method: 'POST', body: '{}' }),
      'Task restored.',
      () => removeArchivedTask(id),
      focusTarget,
    );
  }

  function deleteArchivedTask(task) {
    if (pendingActionKeys.current.has(task.id)) return undefined;
    const focusTarget = captureFocusTarget(document.activeElement);
    if (!window.confirm(`Permanently delete "${task.title}" and all of its history and notifications? This cannot be undone.`)) {
      return undefined;
    }
    return runTaskAction(
      task.id,
      () => api(`/tasks/${task.id}/permanent`, { method: 'DELETE' }),
      'Archived task and its history deleted.',
      () => removeArchivedTask(task.id),
      focusTarget,
    );
  }

  function navigateToPage(page) {
    setCalendarSelectedDate(null);
    if (page === 'calendar' || page === 'agenda') {
      setTab('agenda');
      setAgendaSection(page);
    } else if (page === 'tasks' || page === 'history' || page === 'notifications') {
      setTab(page);
    }
  }


  if (!authChecked) {
    return <main className="loading-screen"><BrandMark variant={brandIcon} /><p>Getting things ready…</p></main>;
  }
  if (!user) {
    return (
      <AuthScreen
        brandIcon={brandIcon}
        onSignedIn={handleSignedIn}
        darkMode={darkMode}
        onThemeChange={setDarkMode}
        startupError={pageError}
        canRetryStartup={startupRetryable}
        onClearStartupError={() => setPageError('')}
        onRetryStartup={retryStartup}
      />
    );
  }

  const currentTasks = showArchived ? archivedTasks : tasks;
  const visibleTasks = filterTasksByQuery(currentTasks, taskSearch);
  const currentPage = currentPageDetails(tab, agendaSection, showArchived);
  const loadPanel = (loaded, noun) => (loaded ? null : dataError ? (
    <div className="empty-state">
      <h2>Couldn’t load {noun}</h2>
      <p>Check your connection and try again.</p>
      <button className="secondary-button" onClick={() => setDataRetry((n) => n + 1)}>
        Retry
      </button>
    </div>
  ) : (
    <div className="empty-state" role="status">
      <h2>Loading {noun}…</h2>
    </div>
  ));
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <button
            type="button"
            className="brand-mark-button"
            aria-label={`Logo style: ${brandIconLabel(brandIcon)}. Change logo style`}
            title="Change logo style"
            onClick={() => {
              const next = nextBrandIcon(brandIcon);
              setBrandIcon(next);
              saveBrandIcon(next);
            }}
          >
            <BrandMark small variant={brandIcon} />
          </button>
          <a
            className="brand-name"
            href="/"
            aria-label="task_keeper home"
            onClick={(event) => {
              event.preventDefault();
              setCalendarSelectedDate(null);
              setShowArchived(false);
              setAgendaSection('agenda');
              setTab('tasks');
            }}
          >
            task_keeper
          </a>
        </div>
        <p className="sidebar-caption">YOUR SPACE</p>
        <nav className="main-nav" aria-label="Main navigation">
          <div className="desktop-nav">
            <button
              className={tab === 'tasks' ? 'nav-item nav-tasks active' : 'nav-item nav-tasks'}
              aria-current={tab === 'tasks' ? 'page' : undefined}
              onClick={() => navigateToPage('tasks')}
            >
              <span aria-hidden="true">○</span> My tasks
            </button>
            <div className="nav-group">
              <button
                className={tab === 'agenda' && agendaSection === 'agenda'
                  ? 'nav-item nav-agenda active'
                  : 'nav-item nav-agenda'}
                aria-current={tab === 'agenda' && agendaSection === 'agenda' ? 'page' : undefined}
                onClick={() => navigateToPage('agenda')}
              >
                <span aria-hidden="true">▦</span> Agenda
              </button>
              <button
                className={tab === 'agenda' && agendaSection === 'calendar'
                  ? 'nav-item nav-subitem nav-calendar active'
                  : 'nav-item nav-subitem nav-calendar'}
                aria-current={tab === 'agenda' && agendaSection === 'calendar' ? 'page' : undefined}
                onClick={() => navigateToPage('calendar')}
              >
                <span aria-hidden="true">↳</span> Calendar
              </button>
            </div>
            <button
              className={tab === 'history' ? 'nav-item nav-history active' : 'nav-item nav-history'}
              aria-current={tab === 'history' ? 'page' : undefined}
              onClick={() => navigateToPage('history')}
            >
              <span aria-hidden="true">↺</span> History
            </button>
            <button
              className={tab === 'notifications' ? 'nav-item nav-notifications active' : 'nav-item nav-notifications'}
              aria-current={tab === 'notifications' ? 'page' : undefined}
              onClick={() => navigateToPage('notifications')}
            >
              <span aria-hidden="true">♧</span> Notifications
              {unreadCount > 0 && <span className="count-badge">{unreadCount}</span>}
            </button>
          </div>
          <label className={`mobile-page-picker mobile-page-picker-${currentPage.tone}`}>
            <span className="mobile-page-picker-mark" aria-hidden="true">{currentPage.symbol}</span>
            <select
              aria-label="Navigate to page"
              value={tab === 'agenda' ? agendaSection : tab}
              onChange={(event) => navigateToPage(event.currentTarget.value)}
            >
              <option value="tasks">My tasks</option>
              <option value="agenda">Agenda</option>
              <option value="calendar">Calendar</option>
              <option value="history">History</option>
              <option value="notifications">
                Notifications{unreadCount > 0 ? ` (${unreadCount})` : ''}
              </option>
            </select>
            <span className="mobile-page-picker-arrow" aria-hidden="true">⌄</span>
          </label>
        </nav>
        <div className="sidebar-bottom">
          <div className="user-chip">
            <button
              className="avatar avatar-toggle"
              type="button"
              aria-label={showUserEmail ? 'Hide email address' : 'Show email address'}
              aria-expanded={showUserEmail}
              aria-controls="user-email-display"
              title={showUserEmail ? 'Hide email address' : 'Show email address'}
              onClick={() => {
                const nextVisibility = !showUserEmail;
                setShowUserEmail(nextVisibility);
                saveUserEmailVisibility(nextVisibility);
              }}
            >
              {user.email.slice(0, 1).toUpperCase()}
            </button>
            <span className="user-email" id="user-email-display" hidden={!showUserEmail}>{user.email}</span>
          </div>
          <button className="nav-item signout-button" onClick={signOut}><span aria-hidden="true">↗</span> Sign out</button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className={`page-indicator page-indicator-${currentPage.tone}`}>
            <span className="page-indicator-mark" aria-hidden="true">{currentPage.symbol}</span>
            <span className="page-indicator-copy">
              <span>Current view</span>
              <strong>{currentPage.label}</strong>
            </span>
          </div>
          {tab === 'tasks' && !showArchived && (
            <button className="primary-button add-button" onClick={() => openNewTask()}><span aria-hidden="true">＋</span> New task</button>
          )}
        </header>

        {!online && (
          <p className="offline-note" role="status">
            You’re offline. Changes can’t be saved until you reconnect.
          </p>
        )}

        {pageError && (
          <div className="page-alert" role="alert" ref={pageAlertRef}>
            <span>{pageError}</span>
            <button onClick={() => setPageError('')} aria-label="Dismiss">×</button>
          </div>
        )}

        {tab === 'tasks' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">{new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(now)}</p>
                <h1 tabIndex={-1}>{showArchived ? 'Archived tasks' : 'Your tasks'}</h1>
                <p className="muted">
                  {showArchived ? 'Past schedules stay here, with their history intact.' : 'One-time tasks and recurring routines, all in view.'}
                </p>
              </div>
              <div className="page-intro-actions">
                <button
                  className="text-button archive-toggle"
                  disabled={loadingArchived}
                  onClick={() => {
                    if (showArchived) setShowArchived(false);
                    else void openArchivedTasks();
                  }}
                >
                  {loadingArchived ? 'Loading archived tasks…' : showArchived ? '← Back to active tasks' : 'View archived'}
                </button>
              </div>
            </div>
            {showArchived && (loadingArchived || (!archivedLoaded && !archivedError)) ? (
              <div className="empty-state" role="status">
                <h2>Loading archived tasks…</h2>
              </div>
            ) : showArchived && !archivedLoaded ? (
              <div className="empty-state">
                <h2>Archived tasks could not be loaded</h2>
                <p>Try again or return to active tasks.</p>
                <button className="secondary-button" onClick={() => void openArchivedTasks()}>
                  Retry
                </button>
              </div>
            ) : !showArchived && !tasksLoaded ? (
              loadPanel(false, 'your tasks')
            ) : currentTasks.length ? (
              <>
                <label className="task-search-control">
                  Search tasks by title or notes
                  <input
                    type="search"
                    value={taskSearch}
                    onChange={(event) => setTaskSearch(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && taskSearch) {
                        event.preventDefault();
                        setTaskSearch('');
                      }
                    }}
                    placeholder="Search tasks"
                  />
                </label>
                {taskSearch.trim() && visibleTasks.length > 0 && (
                  <p className="muted task-search-count" role="status">
                    Showing {visibleTasks.length} of {currentTasks.length} {currentTasks.length === 1 ? 'task' : 'tasks'}
                  </p>
                )}
                {visibleTasks.length ? (
                  <div className="task-list" data-focus-list>
                    {visibleTasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        onEdit={openEditTask}
                        onComplete={completeOccurrence}
                        onSnooze={snoozeOccurrence}
                        onArchive={archiveTask}
                        onRestore={restoreTask}
                        onDelete={deleteArchivedTask}
                        now={now}
                        busy={pendingActions.has(task.id)
                          || (task.occurrence_id ? pendingActions.has(task.occurrence_id) : false)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty-state" role="status">
                    <h2>No tasks match your search</h2>
                    <p>Try a different title or note.</p>
                    <button className="secondary-button" onClick={() => setTaskSearch('')}>
                      Clear search
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state">
                <div className="empty-illustration">✳</div>
                <h2>{showArchived ? 'No archived tasks' : 'Start with one small task'}</h2>
                <p>{showArchived ? 'Archived tasks will appear here.' : 'Add a one-time task or recurring routine and we’ll help you keep it in view.'}</p>
                {!showArchived && <button className="primary-button" onClick={() => openNewTask()}>Create your first task</button>}
              </div>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">Every attempt counts</p>
                <h1 tabIndex={-1}>Task history</h1>
                <p className="muted">Completed and missed occurrences stay here.</p>
              </div>
              {historyLoaded && history.length > 0 && (
                <button
                  className="quiet-button danger-button clear-all-button"
                  onClick={clearHistory}
                  disabled={clearingHistory}
                >
                  {clearingHistory ? 'Clearing…' : 'Clear history'}
                </button>
              )}
            </div>
            {(historyFilter !== 'all' || (historyLoaded && history.length > 0)) && (
              <label className="task-search-control">
                Show
                <select
                  value={historyFilter}
                  onChange={(event) => void changeHistoryFilter(event.currentTarget.value)}
                  disabled={clearingHistory}
                >
                  <option value="all">All entries</option>
                  <option value="completed">Completed</option>
                  <option value="missed">Missed</option>
                </select>
              </label>
            )}
            {!historyLoaded ? loadPanel(false, 'your history') : history.length ? (
              <>
                <div className="history-list" data-focus-list>
                  {history.map((item) => (
                    <article key={item.id} className="history-item" data-focus-item={item.id}>
                      <span
                        className={`history-icon ${historyOutcome(item).missed ? 'history-missed' : 'history-complete'}`}
                        aria-hidden="true"
                      >
                        {historyOutcome(item).missed ? '!' : '✓'}
                      </span>
                      <div className="history-main">
                        <h3 title={item.title}>{item.title}</h3>
                        <p>Due {formatDue(item.due_at, item.timezone)}</p>
                        <SnoozeHistory snoozes={item.snooze_history} timezone={item.timezone} />
                        {item.completed_at && (
                          <p>Completed {formatDue(item.completed_at, item.timezone)}</p>
                        )}
                      </div>
                      <span className={`history-status ${historyOutcome(item).missed ? 'missed-text' : ''}`}>
                        {historyOutcome(item).label}
                      </span>
                      <button
                        className="quiet-button danger-button history-delete"
                        aria-label={`Delete history entry for ${item.title}`}
                        onClick={() => deleteHistoryItem(item)}
                        disabled={pendingHistoryIds.has(item.id)}
                      >
                        Delete
                      </button>
                    </article>
                  ))}
                </div>
                {historyNextCursor !== null && (
                  <button
                    className="secondary-button load-more"
                    onClick={loadOlderHistory}
                    disabled={loadingOlderHistory}
                  >
                    {loadingOlderHistory ? 'Loading older history…' : 'Load older history'}
                  </button>
                )}
              </>
            ) : historyFilter !== 'all' ? (
              <div className="empty-state" role="status">
                <h2>No {historyFilter} entries</h2>
                <p>Choose All entries to see the rest of your history.</p>
              </div>
            ) : <div className="empty-state"><h2>Your history starts here</h2><p>Task occurrences will appear as they come due.</p></div>}
          </div>
        )}

        {tab === 'agenda' && (
          <div className={agendaSection === 'calendar' ? 'page-content calendar-page-content' : 'page-content'}>
            <div className="page-intro">
              <div>
                <p className="eyebrow">{agendaSection === 'calendar' ? 'Plan the month ahead' : 'Plan the week ahead'}</p>
                <h1 tabIndex={-1}>{agendaSection === 'calendar' ? 'Calendar' : 'Upcoming agenda'}</h1>
                <p className="muted">
                  {agendaSection === 'calendar'
                    ? 'Browse scheduled tasks by month; times are shown in your time zone.'
                    : 'The next seven days, with times shown in your time zone.'}
                </p>
              </div>
            </div>
            {agendaSection === 'agenda' ? (
              agendaLoaded ? (
                <AgendaView
                  occurrences={agenda}
                  onComplete={completeOccurrence}
                  onSnooze={snoozeOccurrence}
                  pendingActions={pendingActions}
                  now={now}
                />
              ) : agendaError ? (
                <div className="empty-state">
                  <h2>Your agenda could not be loaded</h2>
                  <p>Check your connection and try again.</p>
                  <button className="secondary-button" onClick={() => setViewRetry((n) => n + 1)}>
                    Retry
                  </button>
                </div>
              ) : (
                <div className="empty-state" role="status">
                  <h2>Loading your agenda…</h2>
                </div>
              )
            ) : calendarError && calendarLoadedKey !== calendarRangeKey ? (
              <div className="empty-state">
                <h2>Your calendar could not be loaded</h2>
                <p>Check your connection and try again.</p>
                <button className="secondary-button" onClick={() => setViewRetry((n) => n + 1)}>
                  Retry
                </button>
              </div>
            ) : calendarLoaded ? (
              <CalendarView
                month={calendarMonth}
                occurrences={calendarOccurrences}
                tasks={tasks}
                tasksLoaded={tasksLoaded}
                tasksError={dataError}
                onRetryTasks={() => setDataRetry((n) => n + 1)}
                onEdit={openEditTask}
                onComplete={completeOccurrence}
                onSnooze={snoozeOccurrence}
                onArchive={archiveTask}
                onRestore={restoreTask}
                onDelete={deleteArchivedTask}
                onCreateTask={(dueDate) => openNewTask({ frequency: 'once', dueDate })}
                onMonthChange={(offset) => {
                  setCalendarMonth((current) => localCalendarDate(
                    current.getFullYear(),
                    current.getMonth() + offset,
                    1,
                  ));
                }}
                onGoToToday={() => {
                  const today = new Date();
                  setCalendarMonth(localCalendarDate(today.getFullYear(), today.getMonth(), 1));
                }}
                selectedDate={calendarSelectedDate}
                onSelectedDateChange={(date) => {
                  setCalendarDayChosen(true);
                  setCalendarSelectedDate(date);
                }}
                focusDayHeading={calendarDayChosen}
                busy={calendarRefreshing || calendarLoadedKey !== calendarRangeKey}
                loading={calendarLoadedKey !== calendarRangeKey}
                pendingActions={pendingActions}
                now={now}
              />
            ) : (
              <div className="empty-state" role="status">
                <h2>Loading your calendar…</h2>
              </div>
            )}
          </div>
        )}

        {tab === 'notifications' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">A gentle nudge</p>
                <h1 tabIndex={-1}>Notifications</h1>
                <p className="muted">Reminders and schedule updates from your tasks.</p>
              </div>
              {notifications.length > 0 && (
                <div className="page-intro-actions">
                  {unreadCount > 0 && (
                    <button
                      className="quiet-button"
                      onClick={markAllRead}
                      disabled={clearingNotifications || pendingNotificationIds.has('all')}
                    >
                      Mark all as read
                    </button>
                  )}
                  <button
                    className="quiet-button danger-button"
                    onClick={clearNotifications}
                    disabled={clearingNotifications}
                  >
                    {clearingNotifications ? 'Clearing…' : 'Clear notifications'}
                  </button>
                </div>
              )}
            </div>
            <NotificationSettings
              settings={settings}
              browserPermission={browserPermission}
              browserAlertsReady={browserAlertsReady}
              backgroundPushReady={backgroundPushReady}
              onChange={updatePreferences}
              onEnableBrowser={enableBrowserNotifications}
              onEnablePush={enableBackgroundPush}
              onDisablePush={disableBackgroundPush}
              notice={settingsNotice}
              busy={settingsBusy}
            />
            {(notificationFilter !== 'all' || (notificationsLoaded && notifications.length > 0)) && (
              <label className="task-search-control">
                Show
                <select
                  value={notificationFilter}
                  onChange={(event) => setNotificationFilter(event.currentTarget.value)}
                >
                  <option value="all">All notifications</option>
                  <option value="unread">Unread only</option>
                </select>
              </label>
            )}
            {!notificationsLoaded ? loadPanel(false, 'your notifications') : visibleNotifications(notifications, notificationFilter).length ? (
              <>
                <div className="notification-list" data-focus-list>
                  {visibleNotifications(notifications, notificationFilter).map((notification) => {
                    const reminderActions = reminderTaskActions(notification, tasks, now);
                    const reminderBusy = reminderActions
                      ? pendingActions.has(reminderActions.task.id)
                        || pendingActions.has(reminderActions.task.occurrence_id)
                      : false;
                    return (
                    <article
                      key={notification.id}
                      data-focus-item={notification.id}
                      className={`notification-item ${notification.read_at ? '' : 'notification-unread'}`}
                    >
                      <button
                        className="notification-content"
                        onClick={() => markRead(notification)}
                        aria-label={`${notification.read_at ? '' : 'Mark as read: '}${notification.title}. ${notification.body}`}
                        disabled={Boolean(notification.read_at) || pendingNotificationIds.has(notification.id)}
                      >
                        <span className="notification-indicator" />
                        <span className="notification-copy">
                          <strong>{notification.title}</strong>
                          <span>{notification.body}</span>
                          <small>{notificationDateFormatter.format(new Date(notification.created_at))}</small>
                        </span>
                        {!notification.read_at && <span className="unread-label">New</span>}
                      </button>
                      {reminderActions && (
                        <div className="notification-task-actions">
                          <button
                            className="secondary-button small-button"
                            aria-label={`Complete ${reminderActions.task.title}`}
                            onClick={() => completeOccurrence(reminderActions.task.occurrence_id)}
                            disabled={reminderBusy}
                          >
                            Complete
                          </button>
                          {reminderActions.canSnooze && (
                            <button
                              className="quiet-button"
                              aria-label={`Snooze ${reminderActions.task.title} for 30 minutes`}
                              onClick={() => snoozeOccurrence(reminderActions.task.occurrence_id)}
                              disabled={reminderBusy}
                            >
                              Snooze 30m
                            </button>
                          )}
                        </div>
                      )}
                      <button
                        className="quiet-button danger-button notification-delete"
                        aria-label={`Delete notification: ${notification.title}`}
                        onClick={() => deleteNotification(notification)}
                        disabled={pendingNotificationIds.has(notification.id)}
                      >
                        Delete
                      </button>
                    </article>
                    );
                  })}
                </div>
                {notificationNextCursor !== null && (
                    <button
                      className="secondary-button load-more"
                      onClick={loadOlderNotifications}
                      disabled={loadingOlderNotifications}
                    >
                      {loadingOlderNotifications ? 'Loading older notifications…' : 'Load older notifications'}
                    </button>
                )}
              </>
            ) : notificationFilter === 'unread' && notifications.length > 0 ? (
              <div className="empty-state" role="status">
                <h2>No unread notifications</h2>
                <p>Choose All notifications to see the ones you have read.</p>
              </div>
            ) : <div className="empty-state"><h2>All quiet for now</h2><p>Your reminders and schedule notices will show up here.</p></div>}
          </div>
        )}
        <ThemeFooter darkMode={darkMode} onThemeChange={setDarkMode} />
      </main>
      <div className="toast-region" role="status">
        {toast && <div className="toast">{toast}</div>}
      </div>
      {modalTask !== undefined && (
        <TaskForm
          key={modalTask?.id ?? 'new'}
          task={modalTask}
          initialFrequency={newTaskDefaults?.frequency ?? 'daily'}
          initialDueDate={newTaskDefaults?.dueDate}
          onClose={() => {
            setModalTask(undefined);
            setNewTaskDefaults(null);
          }}
          onSave={saveTask}
        />
      )}
    </div>
  );
}
