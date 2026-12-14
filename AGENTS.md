# AGENTS.md

Guidance for AI coding agents (Codex, Copilot, Claude, etc.) working on task_keeper. For the full reference, see [overview.md](./overview.md). For setup, see [README.md](./README.md).

## What this is

A personal task manager with one-time schedules, recurring daily/weekly/monthly/yearly routines, and missed-task reminders. JavaScript only: React 19 + Vite client, Express 5 API, MongoDB Atlas, optional Redis for shared authentication rate limits and short-lived per-user API read caching, npm workspaces (`client`, `server`).

## Commands (run from the repo root)

| Task | Command |
| --- | --- |
| Install | `npm install` |
| Start Redis before running the app | `docker compose -f compose.redis.yml up -d` |
| Run everything (API :3001 + web :5173), after starting Redis | `npm run dev` (the Vite proxy in `client/vite.config.js` targets port 3001) |
| Production build | `npm run build` |
| Run automated tests | `npm test` |
| Run production server (after build, with `NODE_ENV=production`) | `npm start` |

On Windows PowerShell, use `npm.cmd` if `npm.ps1` is blocked. PowerShell has no `&&`; chain with `;`.

For production, build the client first, set `NODE_ENV=production` in the server environment, then run `npm start`. Express serves the frontend from the Git-ignored repository-root `build/` folder when present. Generate this folder on the deployment host or include it as a build artifact. Production requests must arrive over HTTPS through a trusted proxy: redirect HTTP to HTTPS, set `TRUST_PROXY` to the proxy hop count (for example `1`) or its exact address or CIDR range (never `true`), and keep the app listener private. See [README.md](./README.md) for platform-specific commands and deployment requirements.

## Git

The default branch is `master`, not `main`. Develop on a feature branch and merge through a pull request into `master`. CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, and `npm run build` on pushes and pull requests.

## Before you start

1. `.env` must exist with `MONGODB_URI` and a high-entropy `JWT_SECRET` (at least 32 characters and 128 estimated bits, with no repeated, sequential, or placeholder patterns; `openssl rand -base64 48` works); never print, log, commit, or paste it.
2. Check whether the app is already running: `curl http://localhost:3001/api/health` should return `{"status":"ok"}` (503 `{"status":"degraded"}` means no scheduler tick has finished in the last 2 minutes).
3. Run `git status` and `git log` to see the current state. Commit meaningful changes.
4. Development Vite and API servers bind to all interfaces by default; use them only on a trusted network. Set `HOST=127.0.0.1` before starting them to restrict both servers to the local machine. In PowerShell, use `$env:HOST='127.0.0.1'; npm.cmd run dev`.

Redis defaults to `redis://localhost:6379`. Local development can start it with the Compose file above; if Redis is unavailable, authentication limits fall back to process-local memory and cached reads go directly to MongoDB. Keep an existing `.env` file intact and never print its values.

Before starting the local app with `npm run dev` (or `npm.cmd run dev` in PowerShell), always run `docker compose -f compose.redis.yml up -d` from the repository root.

## Where things live

- `server/src/tasks.js`: task/occurrence routes and lifecycle (create, edit, snooze, complete, archive, delete).
- `server/src/history.js`: History list, clear, and single-entry delete routes, mounted ahead of the task router.
- `server/src/scheduler.js`: 15-second tick that creates occurrences, marks missed, and creates notifications; it also runs the delivery loop.
- `server/src/delivery.js`: the delivery outbox that claims, sends, retries, and records email and push deliveries.
- `server/src/reminderRules.js`: reminder eligibility and notification-preference defaults shared by the scheduler and delivery outbox.
- `server/src/recurrence.js`: timezone-aware next-due calculations and Calendar range projections.
- `server/src/deliveryRetry.js` and `server/src/pushDelivery.js`: notification delivery retry state and push progress tracking.
- `server/src/shutdown.js`: resilient ordered cleanup of services during shutdown.
- `server/test/`: focused Node.js regression tests.
- `server/src/notificationDeliveries.js`: shared delivery-cancellation helpers (`tasks.js` re-exports `cancelOccurrenceNotificationDeliveries`); repeat reminders use it to cancel earlier unsent deliveries.
- `server/src/notifications.js`: in-app notifications, preferences, push subscriptions.
- `client/src/App.jsx`: the app shell. It owns the active tab, view-preference saving, theme, and the task action handlers (complete, snooze, archive, restore, delete, save), and composes the pieces below.
- `client/src/components/`: presentational views (`TaskForm`, `TaskCard`, `AgendaView`, `CalendarView` with the day view, `AuthScreen`, `NotificationSettings`, `ThemeFooter`). `App.jsx` re-exports the ones `client/test/taskForm.test.js` imports from the App module.
- `client/src/hooks/`: state slices extracted from `App()` (`useAuthSession`, `useNotifications` with `useNotificationSettings`, `useTasks`, `useAgenda`, `useCalendar`, `useHistory`). Keep their generation counters and `isCurrentSession` guards; the notification poll uses a ref plus a stable interval, so do not put changing callbacks in its dependencies.
- `client/src/lib/format.js` and `client/src/calendarDates.js`: shared date/format and Calendar grid helpers.
- `client/public/theme-init.js`: CSP-safe pre-paint theme script (the server CSP forbids inline scripts).
- `client/src/viewPreferences.js`: validated same-tab persistence for the active view, Calendar month/day, and archived-task mode.
- `client/src/styles.css`: all styling, with CSS-variable light and dark themes.

## Conventions

- Mongo documents use UUID string `_id` and camelCase fields. API responses use snake_case; keep that mapping.
- Multi-document changes use `withMongoTransaction` (needs an Atlas or replica-set MongoDB; startup refuses a standalone server). Bulk deletes run in batches of 1,000 per transaction.
- Scope every user-data query and mutation by the authenticated `userId`. System-wide scheduler and lease queries are not user data. One-time tasks have one scheduled occurrence and must never be advanced into a repeat.
- Completing a one-time task sets its task-level completion timestamp so the task card remains marked completed if history is deleted; changing its schedule clears the marker and creates a new occurrence.
- Input validation uses zod in `server/src/validation.js`.
- Tests and fixtures must never contain secret-like literals (long random-looking keys, tokens, JWT secrets, VAPID keys, credentialed URIs), even fake ones: secret scanners flag them and they are costly to scrub from history. Generate such values at run time (for example `crypto.randomBytes`), or use obviously readable placeholders. If a secret-like value is ever committed, remove it and rewrite history so it never existed.
- Users must never see raw server or stack errors. Show short friendly messages.
- The repository owner has GitHub's "Keep my email addresses private" and "Block command line pushes that expose my email" turned on (since 2026-12-13). Anything that must carry the owner's email uses `20675458+BrandonGriffith@users.noreply.github.com`. Never put any other personal email address in a commit, file, or pull request. This does not change how agents author their own commits.
- Keep changes surgical. Update `overview.md` and `README.md` when behavior, routes, or setup change.

## UI rules (the user cares about these)

- Mobile must remain a full-width single column. Do not shrink it into a small box or leave large empty areas.
- Dark mode is the default when no theme preference is saved. The switch lives in `.theme-footer` at the bottom of sign-in/sign-up and signed-in pages, in normal flow. Do not make it `fixed` or `sticky`: that has repeatedly covered content or hidden it.
- Dark mode uses gray text (not white) and keeps colored accents. Reuse the `--accent-*` and `--task-accent` tokens instead of hard-coded hex.
- Calendar is a separate, indented sidebar item directly below Agenda. Its Today button opens the current day's task list; its day view creates one-time tasks prefilled for the selected date, and the active view restores after reload in the same tab. The month grid uses a wider desktop content area and larger text, while staying full-width and seven columns on mobile.
- Reminder settings live at the top of the Notifications page. Tasks, History, and Notifications show Loading/Retry panels until loaded, task actions disable while running (double-tap guard), and form fields stay 16px on small screens.
- Verify UI changes at about 390 px and desktop widths, in both themes, on Tasks, Agenda, Calendar month/day views, History, and Notifications.

## Verification notes

- Run `npm test` for the server and client regression suites and `npm run build` for client build validation; use the browser-control skill for safe, user-visible workflow checks. The server and client test runners are serialized with `--test-concurrency=1` to keep resource use predictable; preserve this setting.
- Editing server files restarts the API (`node --watch`); wait for "API listening" before checking API behavior.
- Preserve key flows: register/login, create tasks of all four frequencies, edit after snooze or missed (no stale "snoozed until" or "missed occurrence"), keep missed tasks actionable until completion or the end of their scheduled local due day, repeated 30-minute snoozes, complete, clear history and notifications, and delete individual history/notifications/archived tasks.

## Pitfalls

- Editing a task must supersede open occurrences and clear snoozes (previous bugs: stale snooze time and ghost missed occurrences).
- A missed occurrence stays actionable until it is completed or its scheduled local due day ends; recalculate stale expiry timestamps before advancing to the next occurrence.
- New accounts start with email reminders off; `EMAIL_DAILY_LIMIT` caps emails per user per 24 hours, counted from the undeletable `emailSendLog` (never from delivery rows, which users can delete); `REGISTRATION_ENABLED=false` closes sign-ups (403). SMTP errors before the message body are retried, but an email that may have been sent (DATA or later, an unknown point, or an interrupted or unrecorded send) is never sent again. The 50-per-hour per-email sign-in ceiling skips browsers holding a signed `task_keeper_device` cookie for that email. Notifications expire after 90 days and finished deliveries after 30 (TTL indexes in `server/src/db.js`).
- A missed occurrence has one reminder notification; snooze-expiry reminders and repeats refresh it rather than inserting more, and 10-minute repeats send push only (no email). Deliveries are created only for configured channels. Accounts without a stored email preference are email off. Snoozes are capped at the due day's end and 24 hours ahead. One-time tasks more than a minute in the past are rejected on create or schedule change, so browser checks that need a due task should use the current minute.
- Monthly day 31 clamps to the month's last day and creates a schedule-adjustment notification. Yearly Feb 29 is rejected.
- Clean up test data through the UI when safe. Do not permanently delete account data unless explicitly authorized; if the UI cannot remove a disposable test account or remaining data, disclose it. Never clean up through direct database access.
