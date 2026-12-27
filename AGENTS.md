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

- `server/src/tasks.js` and `server/src/history.js`: task, occurrence, and history routes/lifecycle.
- `server/src/scheduler.js`, `server/src/recurrence.js`, `server/src/delivery.js`, `server/src/reminderRules.js`, `server/src/notificationDeliveries.js`, `server/src/deliveryRetry.js`, and `server/src/pushDelivery.js`: scheduling, reminders, and delivery state.
- `server/src/notifications.js`, `server/src/auth.js`, `server/src/config.js`, `server/src/db.js`, and `server/src/shutdown.js`: notification APIs, authentication, configuration, persistence, and cleanup.
- `client/src/App.jsx`: shell, view/theme preferences, and task actions. `client/src/components/` contains views; `client/src/hooks/` contains the extracted state slices.
- `client/src/lib/format.js`, `client/src/calendarDates.js`, `client/src/viewPreferences.js`, `client/public/theme-init.js`, and `client/src/styles.css`: shared formatting, calendar/date helpers, saved views, pre-paint theme, and styling.
- `server/test/` and `client/test/`: focused Node.js regression tests.

## Conventions

- Mongo documents use UUID string `_id` values and camelCase fields; preserve snake_case API response fields.
- Use `withMongoTransaction` for multi-document changes (MongoDB must be a replica set). Bulk deletes run in batches of 1,000. Scope every user-data read/write to the authenticated `userId`; only system scheduler/lease queries are global.
- One-time tasks have one scheduled occurrence and are never advanced. Completing one sets a task-level timestamp so it stays marked completed if history is deleted; changing its schedule clears the marker and creates a new occurrence.
- Validate input with zod in `server/src/validation.js`. Users must see short, friendly errors, never raw server or stack traces.
- Never put secret-like literals in tests or fixtures, even fake ones; generate values at runtime or use readable placeholders. If one is committed, remove it and rewrite history so it never existed.
- The repository owner uses `20675458+BrandonGriffith@users.noreply.github.com` when their email must appear. Never include another personal email address in commits, files, or pull requests; this does not change how agents author their own commits.
- Keep changes surgical. Update `overview.md` and `README.md` when behavior, routes, or setup changes.

## UI rules

- Keep mobile full-width and single-column. Dark mode is the default; its footer switch stays in normal flow at the bottom of sign-in/sign-up and signed-in pages, never fixed or sticky. Use gray text and the `--accent-*`/`--task-accent` tokens, not hard-coded colors.
- Calendar is an indented sidebar item below Agenda. Today opens today's task list; a selected day creates one-time tasks for that date; restore the active view after reload in the same tab. Keep the month grid wide on desktop and full-width with seven columns on mobile.
- Tasks, History, and Notifications show Loading/Retry until ready; disable task actions while requests run and keep form fields at 16px on small screens.
- Verify UI changes at about 390px and desktop widths, in both themes, across Tasks, Agenda, Calendar month/day, History, and Notifications.

## Verification

- Run `npm test` and `npm run build`; use the task-keeper-control skill for safe user-visible browser checks. Keep server/client tests serialized with `--test-concurrency=1`.
- Editing server files restarts the API under `node --watch`; wait for `API listening` before checking API behavior.
- Preserve key flows: register/login; create all four frequencies; edit after snooze or missed; keep missed tasks actionable through their local due day; repeat 30-minute snoozes; complete; clear history/notifications; and delete individual history, notifications, or archived tasks.

## Pitfalls

- Editing a task must supersede obsolete open occurrences and clear snoozes. A missed occurrence stays actionable through its scheduled local due day; recalculate stale expiry before advancing.
- New accounts and accounts without a stored preference have email reminders off. `EMAIL_DAILY_LIMIT` counts against the undeletable `emailSendLog`; deleting history or delivery rows must not reset it. `REGISTRATION_ENABLED=false` closes sign-ups with 403. The 50-per-hour per-email sign-in cap skips browsers holding that email's signed `task_keeper_device` cookie.
- Retry SMTP failures only when delivery is known not to have reached the message body. Never resend after DATA, an unknown/interrupted outcome, or an unrecorded send. A missed occurrence has one reminder notification; snooze-expiry reminders and repeats refresh it. Ten-minute repeats send push only, and deliveries are created only for configured channels. Notifications expire after 90 days; finished deliveries after 30.
- Snoozes stop at the local due-day end or 24 hours ahead. One-time tasks more than a minute in the past are rejected on create/reschedule; browser checks needing a due task should use the current minute. Monthly day 31 clamps to month end with an adjustment notification; yearly February 29 is rejected.
- Clean up test data through the UI when safe. Never permanently delete account data without explicit authorization or use direct database access for cleanup; disclose any disposable data the UI cannot remove.
