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
        if (!id.endsWith('/src/App.jsx')) return null;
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
    for (const frequency of ['daily', 'weekly', 'monthly', 'yearly']) {
      for (const saving of [false, true]) {
        setSaving(saving);
        const html = renderToStaticMarkup(React.createElement(TaskForm, {
          task: {
            title: 'Test', frequency, due_time: '09:00', timezone: 'UTC',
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
