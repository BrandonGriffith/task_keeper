import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

async function withAppModule(run) {
  const mockId = '\0task-form-react-test';
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true },
    appType: 'custom',
    plugins: [{
      name: 'task-form-react-test',
      enforce: 'pre',
      resolveId(source) {
        if (source === 'virtual:task-form-react-test') return mockId;
        return null;
      },
      transform(code, id) {
        if (!id.endsWith('/src/App.jsx') && !id.includes('/src/components/')) return null;
        return code.replace("from 'react';", "from 'virtual:task-form-react-test';");
      },
      load(id) {
        if (id !== mockId) return null;
        return `
          export { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
          import { useState as realUseState } from 'react';
          let saving;
          let first;
          export function setSaving(value) { saving = value; first = true; }
          export function useState(initial) {
            if (first) { first = false; return [saving, () => {}]; }
            return realUseState(initial);
          }
        `;
      },
    }],
  });
  const originalDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  try {
    const app = await server.ssrLoadModule('/src/App.jsx');
    const { setSaving } = await server.ssrLoadModule('virtual:task-form-react-test');
    await run(app, setSaving);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    await server.close();
  }
}

test('task fields are disabled while a save is in progress', async () => {
  await withAppModule(async ({ TaskForm }, setSaving) => {
    for (const frequency of ['once', 'daily', 'weekly', 'monthly', 'yearly']) {
      for (const saving of [false, true]) {
        setSaving(saving);
        const html = renderToStaticMarkup(React.createElement(TaskForm, {
          task: {
            title: 'Test', frequency, due_date: '2026-11-30', due_time: '09:00', timezone: 'UTC',
            weekly_day: 1, monthly_day: 1, yearly_month: 1, yearly_day: 1,
          },
          onClose: () => {},
          onSave: () => {},
        }));
        const match = html.match(/<fieldset([^>]*)>([\s\S]*?)<\/fieldset>/);
        assert.ok(match, `${frequency} form must group its editable fields`);
        assert.equal(/\bdisabled=""/.test(match[1]), saving, match[1]);
        const outsideFields = html.replace(match[0], '');
        assert.doesNotMatch(outsideFields, /<(?:input|select|textarea)\b/);
        assert.match(match[2], /<input\b/);
        assert.match(match[2], /<textarea\b/);
        assert.match(match[2], /<select\b/);
      }
    }
  });
});

test('one-time task form exposes a non-repeating option and required date field', async () => {
  await withAppModule(async ({ TaskForm }) => {
    const html = renderToStaticMarkup(React.createElement(TaskForm, {
      task: {
        title: 'Call the dentist',
        frequency: 'once',
        due_date: '2026-11-30',
        due_time: '09:00',
        timezone: 'UTC',
      },
      onClose: () => {},
      onSave: () => {},
    }));

    assert.match(html, /<option value="once"(?: selected="")?>Doesn(?:&#x27;|')t repeat<\/option>/);
    assert.match(html, /<input\b[^>]*type="date"[^>]*required=""/);
    assert.match(html, /This task is scheduled once and will not repeat\./);
  });
});

test('calendar-created tasks default to one-time on the selected calendar date', async () => {
  await withAppModule(async ({ TaskForm }) => {
    const html = renderToStaticMarkup(React.createElement(TaskForm, {
      task: null,
      initialFrequency: 'once',
      initialDueDate: '2030-01-15',
      onClose: () => {},
      onSave: async () => {},
    }));

    assert.match(html, /<option value="once" selected="">Doesn&#x27;t repeat<\/option>/);
    assert.match(html, /<input type="date" required="" min="\d{4}-\d{2}-\d{2}" value="2030-01-15"/);
  });
});

test('completed one-time task cards retain their scheduled date and time', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const html = renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'task',
        title: 'Call the dentist',
        frequency: 'once',
        due_date: '2026-11-30',
        due_time: '09:00',
        timezone: 'UTC',
        occurrence_id: null,
        due_at: null,
        next_due_at: null,
        one_time_completed_at: '2026-11-30T15:50:00.000Z',
        archived: false,
        description: '',
        date_adjusted: false,
      },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(html, /One time/);
    assert.match(html, /Completed/);
    assert.match(html, /2026/);
    assert.doesNotMatch(html, /No open occurrence/);
  });
});

test('one-time task cards without an open occurrence or completion show a neutral state', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const html = renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'task',
        title: 'Call the dentist',
        frequency: 'once',
        due_date: '2026-11-30',
        due_time: '09:00',
        timezone: 'UTC',
        occurrence_id: null,
        due_at: null,
        next_due_at: null,
        one_time_completed_at: null,
        archived: false,
        description: '',
        date_adjusted: false,
      },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(html, /No upcoming occurrence/);
    assert.match(html, /2026/);
  });
});

test('task search matches titles and notes case-insensitively and ignores surrounding whitespace', async () => {
  await withAppModule(async ({ filterTasksByQuery }) => {
    const tasks = [
      { title: 'Water the plants', description: 'Every morning' },
      { title: 'Call the dentist', description: 'Book a cleaning' },
      { title: 'Read', description: 'Dentist appointment notes' },
    ];

    assert.deepEqual(filterTasksByQuery(tasks, '  DENTIST  '), [tasks[1], tasks[2]]);
    assert.deepEqual(filterTasksByQuery(tasks, 'plants'), [tasks[0]]);
    assert.equal(filterTasksByQuery(tasks, ' \t '), tasks);
  });
});

test('missed task cards offer actions only during their scheduled local due day', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const baseTask = {
      id: 'task',
      title: 'Test',
      frequency: 'daily',
      timezone: 'UTC',
      occurrence_id: 'occurrence',
      occurrence_status: 'missed',
      snoozed_until: null,
      archived: false,
      description: '',
      date_adjusted: false,
    };
    const expiredDueAt = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
    const expired = renderToStaticMarkup(React.createElement(TaskCard, {
      task: { ...baseTask, due_at: expiredDueAt },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(expired, /<button[^>]*disabled="">Complete<\/button>/);
    assert.doesNotMatch(expired, />Snooze 30m<\/button>/);

    const dueTodayAt = new Date();
    dueTodayAt.setUTCHours(0, 0, 0, 0);
    const dueToday = renderToStaticMarkup(React.createElement(TaskCard, {
      task: { ...baseTask, due_at: dueTodayAt.toISOString() },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(dueToday, /<button[^>]*>Complete<\/button>/);
    assert.match(dueToday, />Snooze 30m<\/button>/);
  });
});

test('agenda groups upcoming occurrences by the viewer’s local date', async () => {
  await withAppModule(async ({ AgendaView }) => {
    const html = renderToStaticMarkup(React.createElement(AgendaView, {
      now: new Date('2030-01-02T10:00:00.000Z'),
      occurrences: [
        {
          id: 'morning',
          title: 'Water the plants',
          timezone: 'UTC',
          due_at: '2030-01-02T12:00:00.000Z',
          status: 'pending',
        },
        {
          id: 'afternoon',
          title: 'Read a chapter',
          timezone: 'UTC',
          due_at: '2030-01-02T13:00:00.000Z',
          status: 'pending',
        },
        {
          id: 'tomorrow',
          title: 'Take out recycling',
          timezone: 'UTC',
          due_at: '2030-01-03T12:00:00.000Z',
          status: 'pending',
        },
      ],
      onComplete: () => {},
      onSnooze: () => {},
    }));

    assert.equal((html.match(/class="agenda-day"/g) ?? []).length, 2);
    assert.match(html, /Water the plants/);
    assert.match(html, /Read a chapter/);
    assert.match(html, /Take out recycling/);
    assert.match(html, /UTC/);
  });
});

test('agenda actions follow occurrence due-day and snooze rules', async () => {
  await withAppModule(async ({ AgendaView }) => {
    const html = renderToStaticMarkup(React.createElement(AgendaView, {
      now: new Date('2030-01-02T10:00:00.000Z'),
      occurrences: [
        {
          id: 'missed',
          title: 'Missed task',
          timezone: 'UTC',
          due_at: '2030-01-02T09:00:00.000Z',
          status: 'missed',
          snoozed_until: '2030-01-02T10:30:00.000Z',
        },
        {
          id: 'tomorrow',
          title: 'Future task',
          timezone: 'UTC',
          due_at: '2030-01-03T09:00:00.000Z',
          status: 'pending',
        },
      ],
      onComplete: () => {},
      onSnooze: () => {},
    }));

    const missedComplete = html.match(/<button([^>]*)aria-label="Complete Missed task"([^>]*)>/);
    assert.ok(missedComplete);
    assert.doesNotMatch(missedComplete[0], /\bdisabled=""/);
    assert.match(html, /aria-label="Snooze Missed task for 30 minutes"/);

    const futureComplete = html.match(/<button([^>]*)aria-label="Complete Future task"([^>]*)>/);
    assert.ok(futureComplete);
    assert.match(futureComplete[0], /\bdisabled=""/);
    assert.doesNotMatch(html, /aria-label="Snooze Future task for 30 minutes"/);
  });
});

test('agenda shows an empty state when no occurrences are scheduled', async () => {
  await withAppModule(async ({ AgendaView }) => {
    const html = renderToStaticMarkup(React.createElement(AgendaView, {
      occurrences: [],
      onComplete: () => {},
      onSnooze: () => {},
    }));

    assert.match(html, /Nothing on the agenda/);
    assert.match(html, /Upcoming task occurrences will appear here/);
  });
});

test('calendar renders a full month grid, navigation, and scheduled task entries', async () => {
  await withAppModule(async ({ CalendarView }) => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const html = renderToStaticMarkup(React.createElement(CalendarView, {
      month: new Date(2030, 0, 1),
      now: new Date(2030, 0, 15, 8),
      occurrences: [{
        id: 'monthly-review',
        title: 'Review monthly budget',
        timezone,
        due_at: new Date(2030, 0, 15, 9).toISOString(),
        date_adjusted: true,
      }],
      onMonthChange: () => {},
      onGoToToday: () => {},
    }));

    assert.match(html, /January 2030/);
    assert.match(html, /aria-label="Previous month"/);
    assert.match(html, /aria-label="Next month"/);
    assert.match(html, /aria-label="View tasks for/);
    assert.match(html, />Today<\/button>/);
    assert.equal((html.match(/class="calendar-day /g) ?? []).length, 35);
    assert.match(html, /Review monthly budget/);
    assert.match(html, /class="calendar-event-adjusted"/);
    assert.match(html, /dateTime="2030-01-15"/);
  });
});

test('calendar marks completed and missed occurrences in the grid and day view', async () => {
  await withAppModule(async ({ CalendarView }) => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const task = {
      id: 'task-1', title: 'Water plants', description: '', frequency: 'daily', due_time: '09:00', timezone, archived: false,
    };
    const entry = (day, status) => ({
      id: `task-1:${day}`, task_id: 'task-1', title: 'Water plants', timezone,
      due_at: new Date(2030, 0, day, 9).toISOString(), date_adjusted: false, status,
    });
    const props = {
      month: new Date(2030, 0, 1),
      now: new Date(2030, 0, 15, 8),
      occurrences: [entry(13, 'completed'), entry(14, 'missed'), entry(15, null)],
      tasks: [task],
      onMonthChange: () => {},
      onGoToToday: () => {},
    };
    const render = (extra) => renderToStaticMarkup(React.createElement(CalendarView, { ...props, ...extra }));

    const grid = render({ selectedDate: null });
    assert.match(grid, /Water plants \(completed\)/);
    assert.match(grid, /Water plants \(missed\)/);
    assert.equal((grid.match(/class="calendar-event-status"/g) ?? []).length, 2);

    const completed = render({ selectedDate: '2030-01-13' });
    assert.match(completed, /class="due-label">Completed</);
    assert.doesNotMatch(completed, />Complete<\/button>/);
    const missed = render({ selectedDate: '2030-01-14' });
    assert.match(missed, /class="due-label">Missed occurrence</);
    assert.doesNotMatch(missed, />Complete<\/button>/);
    assert.match(render({ selectedDate: '2030-01-15' }), /disabled="">Complete<\/button>/);
  });
});

test("calendar Today button opens today's task list", async () => {
  await withAppModule(async ({ CalendarView }, setSaving) => {
    let selectedDate = null;
    let todayNavigationCount = 0;
    setSaving(false);
    const calendar = CalendarView({
      month: new Date(2030, 0, 1),
      now: new Date(2030, 0, 15, 8),
      occurrences: [],
      onMonthChange: () => {},
      onGoToToday: () => { todayNavigationCount += 1; },
      selectedDate: null,
      onSelectedDateChange: (date) => { selectedDate = date; },
    });

    function findTodayButton(element) {
      if (Array.isArray(element)) {
        for (const child of element) {
          const button = findTodayButton(child);
          if (button) return button;
        }
      } else if (React.isValidElement(element)) {
        if (element.type === 'button' && element.props.children === 'Today') return element;
        return findTodayButton(element.props.children);
      }
      return null;
    }

    const todayButton = findTodayButton(calendar);
    assert.ok(todayButton, 'Calendar should render its Today button');
    todayButton.props.onClick();

    assert.equal(selectedDate, '2030-01-15');
    assert.equal(todayNavigationCount, 1);
  });
});

test('calendar day view shows task actions and disables completion for future and projected occurrences', async () => {
  await withAppModule(async ({ CalendarDayView }) => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const dueAt = new Date(2030, 0, 15, 9);
    const task = {
      id: 'task-1',
      title: 'Review monthly budget',
      description: '',
      frequency: 'daily',
      due_date: null,
      due_time: '09:00',
      timezone,
      weekly_day: null,
      monthly_day: null,
      yearly_month: null,
      yearly_day: null,
      archived: false,
      next_due_at: dueAt.toISOString(),
    };
    const html = renderToStaticMarkup(React.createElement(CalendarDayView, {
      date: new Date(2030, 0, 15),
      occurrences: [
        {
          id: 'monthly-review',
          task_id: 'task-1',
          title: 'Review monthly budget',
          timezone,
          due_at: dueAt.toISOString(),
          date_adjusted: true,
          task,
          open_occurrence_id: 'occurrence-1',
          open_occurrence_status: 'pending',
          open_snoozed_until: null,
        },
        {
          id: 'daily-projection',
          task_id: 'task-2',
          title: 'Daily routine',
          timezone,
          due_at: dueAt.toISOString(),
          date_adjusted: false,
          task: { ...task, id: 'task-2', title: 'Daily routine' },
          open_occurrence_id: null,
          open_occurrence_status: null,
          open_snoozed_until: null,
        },
      ],
      onBack: () => {},
      onCreateTask: () => {},
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(html, /Tasks for this day/);
    assert.match(html, /Review monthly budget/);
    assert.match(html, /Daily routine/);
    assert.match(html, /Moved to this month/);
    assert.match(html, /Back to calendar/);
    assert.match(html, /2 tasks scheduled/);
    assert.match(html, /＋ New task/);
    assert.match(html, /Edit<\/button>/);
    assert.equal((html.match(/disabled="">Complete<\/button>/g) ?? []).length, 2);
    assert.match(html, /Archive<\/button>/);
    assert.doesNotMatch(html, /Snooze 30m/);
  });
});

test('calendar grids preserve dates in years below 100', async () => {
  await withAppModule(async ({ CalendarView }) => {
    const month = new Date(0);
    month.setFullYear(1, 0, 1);
    month.setHours(0, 0, 0, 0);
    const html = renderToStaticMarkup(React.createElement(CalendarView, {
      month,
      occurrences: [],
      onMonthChange: () => {},
      onGoToToday: () => {},
    }));

    assert.equal((html.match(/dateTime="0001-01-/g) ?? []).length, 31);
    assert.equal((html.match(/class="calendar-day calendar-day-outside/g) ?? []).length, 4);
  });
});

test('a disabled Complete button explains that it unlocks on the due day', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const future = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'task',
        title: 'Plan trip',
        frequency: 'daily',
        due_time: '09:00',
        timezone: 'UTC',
        occurrence_id: 'occurrence',
        due_at: future,
        next_due_at: future,
        archived: false,
        description: '',
        date_adjusted: false,
      },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    assert.match(html, /title="Available on the due day"/);
  });
});

test('hasUnsavedChanges detects edits against the initial form values', async () => {
  await withAppModule(async ({ hasUnsavedChanges }) => {
    const initial = { title: '', dueDay: 5 };
    assert.equal(hasUnsavedChanges(initial, { ...initial }), false);
    assert.equal(hasUnsavedChanges(initial, { ...initial, title: 'x' }), true);
    assert.equal(hasUnsavedChanges(initial, { ...initial, dueDay: '5' }), false);
  });
});

test('new task due time stays valid when ten minutes from now wraps past midnight', async () => {
  await withAppModule(async ({ newTaskDueDateTime }) => {
    const evening = { dueDate: '2030-01-06', dueTime: '00:05' };
    // Calendar picked today late in the evening: keep today, use the day's last minute.
    assert.deepEqual(newTaskDueDateTime('2030-01-05', evening, '2030-01-05'), { dueDate: '2030-01-05', dueTime: '23:59' });
    // A past calendar date is clamped to today, with the same fix.
    assert.deepEqual(newTaskDueDateTime('2030-01-01', evening, '2030-01-05'), { dueDate: '2030-01-05', dueTime: '23:59' });
    // No prefilled date or a later date keeps the wrapped default.
    assert.deepEqual(newTaskDueDateTime(undefined, evening, '2030-01-05'), evening);
    assert.deepEqual(newTaskDueDateTime('2030-01-09', evening, '2030-01-05'), { dueDate: '2030-01-09', dueTime: '00:05' });
    // During the day nothing changes.
    const daytime = { dueDate: '2030-01-05', dueTime: '12:10' };
    assert.deepEqual(newTaskDueDateTime('2030-01-05', daytime, '2030-01-05'), daytime);
  });
});

test('new task dates never start in the past', async () => {
  await withAppModule(async ({ clampNewDueDate, CalendarDayView, TaskForm }) => {
    assert.equal(clampNewDueDate('2020-01-01', '2030-01-01', '2030-01-05'), '2030-01-05');
    assert.equal(clampNewDueDate('2030-02-01', '2030-01-01', '2030-01-05'), '2030-02-01');
    assert.equal(clampNewDueDate(undefined, '2030-01-01', '2030-01-05'), '2030-01-01');
    const html = renderToStaticMarkup(React.createElement(TaskForm, {
      task: null, initialFrequency: 'once', initialDueDate: '2030-01-15', onClose: () => {}, onSave: async () => {},
    }));
    assert.match(html, /<input type="date" required="" min="\d{4}-\d{2}-\d{2}" value="2030-01-15"/);
    const props = {
      occurrences: [], onBack: () => {}, onCreateTask: () => {}, onEdit: () => {}, onComplete: () => {},
      onSnooze: () => {}, onArchive: () => {}, onRestore: () => {}, onDelete: () => {},
    };
    const now = new Date(2030, 0, 15, 12);
    const past = renderToStaticMarkup(React.createElement(CalendarDayView, { ...props, date: new Date(2030, 0, 14), now }));
    assert.doesNotMatch(past, /New task/);
    const today = renderToStaticMarkup(React.createElement(CalendarDayView, { ...props, date: new Date(2030, 0, 15), now }));
    assert.match(today, /New task/);
    assert.match(today, /No tasks scheduled/);
    // While the selected day's month is still loading, show a status instead of "No tasks".
    const loading = renderToStaticMarkup(React.createElement(CalendarDayView, {
      ...props, date: new Date(2030, 0, 15), now, loading: true,
    }));
    assert.doesNotMatch(loading, /No tasks scheduled/);
    assert.match(loading, /role="status"[^>]*><h2>Loading…<\/h2>/);
  });
});

test('calendar day view explains missing task actions while tasks load or after they fail', async () => {
  await withAppModule(async ({ CalendarDayView }) => {
    const occurrence = {
      id: 'projected-1', task_id: 'task-1', title: 'Water plants', timezone: 'UTC',
      due_at: new Date(2030, 0, 15, 9).toISOString(), task: null,
    };
    const props = {
      date: new Date(2030, 0, 15), now: new Date(2030, 0, 15, 8), occurrences: [occurrence],
      onBack: () => {}, onCreateTask: () => {}, onEdit: () => {}, onComplete: () => {},
      onSnooze: () => {}, onArchive: () => {}, onRestore: () => {}, onDelete: () => {},
    };
    const loaded = renderToStaticMarkup(React.createElement(CalendarDayView, props));
    assert.doesNotMatch(loaded, /Task actions are unavailable|Loading task actions/);
    const loading = renderToStaticMarkup(React.createElement(CalendarDayView, { ...props, tasksLoaded: false }));
    assert.match(loading, /role="status">Loading task actions…/);
    const failed = renderToStaticMarkup(React.createElement(CalendarDayView, {
      ...props, tasksLoaded: false, tasksError: true, onRetryTasks: () => {},
    }));
    assert.match(failed, /Task actions are unavailable until your tasks load\./);
    assert.match(failed, />Retry<\/button>/);
    assert.match(failed, /Water plants/);
  });
});

test('a finished Calendar entry of a one-time task shows its own date, not the rescheduled one', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const html = renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'once', title: 'Dentist', description: '', frequency: 'once', due_date: '2031-06-20', due_time: '09:00',
        timezone: 'UTC', archived: false, occurrence_id: null, occurrence_status: 'completed', due_at: '2030-01-05T09:00:00.000Z',
      },
      showDisabledComplete: true,
    }));
    assert.match(html, /2030/);
    assert.doesNotMatch(html, /2031/);
  });
});

test('the task form offers the device timezone only when the task uses another one', async () => {
  await withAppModule(async ({ TaskForm }) => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const other = device === 'Asia/Tokyo' ? 'Europe/Paris' : 'Asia/Tokyo';
    const render = (timezone) => renderToStaticMarkup(React.createElement(TaskForm, {
      task: {
        id: 'task', title: 'Walk', description: '', frequency: 'daily', due_time: '08:00', timezone,
      },
      onClose: () => {},
      onSave: () => {},
    }));
    const foreign = render(other);
    assert.ok(foreign.includes(`Use my timezone (${device})`));
    assert.match(foreign, /The due time stays 08:00 on the clock/);
    assert.doesNotMatch(render(device), /Use my timezone|Keep the original timezone/);
  });
});

test('archived cards show the paused schedule, not a stale due date or missed state', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const render = (overrides) => renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'task',
        title: 'Water the plants',
        description: '',
        frequency: 'daily',
        due_time: '09:00',
        due_date: null,
        timezone: 'UTC',
        occurrence_id: 'occurrence',
        occurrence_status: 'missed',
        due_at: '2026-01-05T09:00:00.000Z',
        next_due_at: '2026-01-06T09:00:00.000Z',
        one_time_completed_at: null,
        date_adjusted: true,
        archived: true,
        ...overrides,
      },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    const recurring = render({});
    assert.match(recurring, /Schedule paused/);
    assert.match(recurring, /9:00/);
    assert.doesNotMatch(recurring, /2026|Missed|task-card-missed|Next due|last day/);

    const oneTime = { frequency: 'once', due_date: '2026-11-30', occurrence_status: 'pending' };
    assert.match(render(oneTime), /Schedule paused.*2026/);
    const completed = render({
      ...oneTime, occurrence_id: null, next_due_at: null, one_time_completed_at: '2026-11-30T09:10:00.000Z',
    });
    assert.match(completed, /Completed/);
    assert.doesNotMatch(completed, /Schedule paused/);
  });
});

test('agenda items show the task notes when there are any', async () => {
  await withAppModule(async ({ AgendaView }) => {
    const occurrence = {
      title: 'Water the plants', timezone: 'UTC', due_at: '2030-01-02T12:00:00.000Z', status: 'pending',
    };
    const html = renderToStaticMarkup(React.createElement(AgendaView, {
      now: new Date('2030-01-02T10:00:00.000Z'),
      occurrences: [
        { ...occurrence, id: 'with-notes', description: 'Use the blue can' },
        { ...occurrence, id: 'without-notes', description: '' },
      ],
      onComplete: () => {},
      onSnooze: () => {},
    }));
    assert.equal((html.match(/class="agenda-notes"/g) ?? []).length, 1);
    assert.match(html, /Use the blue can/);
  });
});

test('history lists a few snoozes in full and sums up longer lists', async () => {
  await withAppModule(async ({ SnoozeHistory }) => {
    const render = (snoozes) => renderToStaticMarkup(React.createElement(SnoozeHistory, { snoozes, timezone: 'UTC' }));
    const at = (minute) => `2030-01-02T12:${String(minute).padStart(2, '0')}:00.000Z`;
    assert.equal(render([]), '');
    const two = render([at(0), at(30)]);
    assert.equal((two.match(/Snoozed /g) ?? []).length, 2);
    assert.doesNotMatch(two, /<details/);
    const many = render([at(0), at(10), at(20), at(30), at(40)]);
    assert.match(many, /<details class="snooze-history"><summary>Snoozed 5 times<\/summary>/);
    assert.equal((many.match(/<p>Snoozed /g) ?? []).length, 5);
  });
});

test('long task notes are clamped behind Show more', async () => {
  await withAppModule(async ({ TaskCard }) => {
    const card = (description) => renderToStaticMarkup(React.createElement(TaskCard, {
      task: {
        id: 'task',
        title: 'Plan the trip',
        frequency: 'daily',
        due_time: '09:00',
        timezone: 'UTC',
        occurrence_id: null,
        due_at: null,
        next_due_at: null,
        archived: false,
        description,
        date_adjusted: false,
      },
      onEdit: () => {},
      onComplete: () => {},
      onSnooze: () => {},
      onArchive: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }));

    const long = card('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
    assert.match(long, /class="task-description task-description-clamped"/);
    assert.match(long, /aria-expanded="false"[^>]*>Show more<\/button>/);

    const short = card('Bring the passport');
    assert.doesNotMatch(short, /task-description-clamped/);
    assert.doesNotMatch(short, /Show more/);
  });
});

test('the task name shows a character count near its limit', async () => {
  await withAppModule(async ({ TaskForm }) => {
    const form = (title) => renderToStaticMarkup(React.createElement(TaskForm, {
      task: { title, frequency: 'daily', due_time: '09:00', timezone: 'UTC' },
      onClose: () => {},
      onSave: async () => {},
    }));
    assert.match(form('x'.repeat(100)), /<small class="character-count">100\/120<\/small>/);
    assert.doesNotMatch(form('Water the plants'), /character-count/);
  });
});
