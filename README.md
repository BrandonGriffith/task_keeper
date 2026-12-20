# task_keeper

A personal-first task manager built with JavaScript, React, Node.js/Express, and MongoDB. Schedule one-time tasks or daily, weekly, monthly, and yearly routines; mark each occurrence complete; review missed and completed history; and receive reminders.

## Contents

- [Requirements](#requirements)
- [Configure MongoDB Atlas](#configure-mongodb-atlas)
- [Run in development](#run-in-development)
- [Build and run in production](#build-and-run-in-production)
- [Automated tests](#automated-tests)
- [Working with AI agents](#working-with-ai-agents)
- [Features](#features)
- [Environment variables](#environment-variables)

## Requirements

- Node.js 22.12 or newer (the project's `engines` floor: `concurrently` 10 needs Node 22, and on Node 22 Vite 8 needs 22.12 or newer)
- npm
- A MongoDB replica set. MongoDB Atlas is supported through an SRV connection string; local development needs a replica-set configuration because the app uses MongoDB transactions. The server checks this when it connects and refuses a standalone server with a clear error.

## Configure MongoDB Atlas

1. In Atlas, create a database user with access to the database this app will use.
2. In Atlas **Network Access**, allow the IP address/network from which the API server will connect. For production, prefer a narrowly scoped network rule over `0.0.0.0/0`.
3. Copy the **Drivers / Node.js** connection string from the Atlas cluster page.
4. Copy `.env.example` to a private `.env` file in the repository root (`cp .env.example .env`) and set `MONGODB_URI` and `MONGODB_DATABASE=task_keeper` (or your chosen database name).
5. Replace the URI's username, password, and cluster host with the values from your Atlas account. URL-encode reserved characters in the database username/password before putting them in the URI.
6. Set `JWT_SECRET` to a high-entropy random value. Startup rejects secrets shorter than 32 characters, with less than 128 estimated bits of entropy, with fewer than 10 distinct characters, made of one repeated block, containing a run of 8 or more sequential characters (such as `abcdefgh` or `87654321`), or containing placeholder words such as `secret`, `password`, `example`, `qwerty`, or `change-me`. Generate a suitable value with `openssl rand -base64 48`.

Keep `.env` private and out of source control. Do not paste database credentials into application code, commit them, or share a populated connection string. If a credential has been exposed, rotate the database user's password in Atlas and update the private `.env`.

The API creates the required MongoDB collections and indexes at startup. Atlas may create the database and collections on first write.

## Run in development

Keep your private `.env` file with your MongoDB URI and JWT secret. Do not commit or share its contents.

Start the app from WSL:

```sh
npm install
docker compose -f compose.redis.yml up -d
npm run dev
```

If you use Windows PowerShell instead, use `npm.cmd` for the npm commands:

```powershell
npm.cmd install
docker compose -f compose.redis.yml up -d
npm.cmd run dev
```

If Docker reports permission denied from WSL, run the Compose command with `sudo`. Redis listens on `localhost:6379`; the Compose service stores its data in a named volume and enables append-only persistence. The server defaults `REDIS_URL` to `redis://localhost:6379`, so no `.env` edit is required for local Redis. Redis remains optional at runtime: when it is unavailable, rate limits use process-local memory and cached reads go directly to MongoDB. Set `REDIS_URL=` in `.env` to disable Redis instead of attempting a connection.

The React frontend is served at `http://localhost:5173`. The Express API listens at `http://localhost:3001`, and Vite proxies `/api` requests to it (the proxy target is fixed at port 3001 in `client/vite.config.js`, so change both if you change `PORT`). `npm run dev` trusts loopback proxies so authentication limits use the client address forwarded by Vite, which replaces incoming forwarding headers. Only trusted processes on the API host should be able to connect via loopback, since they can supply their own forwarded headers.

**WSL performance:** For faster installs and development startup, keep the checkout and its `node_modules` on the WSL Linux filesystem (for example, under `~/projects`) rather than under `/mnt/c`. Accessing many Node.js files across the Windows-mounted filesystem can slow startup. Keep Windows and WSL installs separate; do not share the same `node_modules` between them.

**Network exposure:** By default, both development servers bind to all interfaces, so other devices on the same network may be able to reach them. Use development mode only on a trusted network; use HTTPS and production configuration for deployments.

To keep both development servers reachable only from the same machine, set `HOST` to `127.0.0.1`. In WSL or another POSIX shell, run:

```sh
HOST=127.0.0.1 npm run dev
```

In Windows PowerShell, run:

```powershell
$env:HOST = '127.0.0.1'
npm.cmd run dev
```

When `HOST` is unset, the all-interface behavior is preserved.

In production, terminate TLS at the reverse proxy, redirect all HTTP traffic to HTTPS there, and do not expose the app listener directly to untrusted networks. The app rejects production requests that Express does not recognize as secure with `426 HTTPS is required`; this includes `/api/health`, so health probes must also arrive through the trusted proxy over HTTPS. While MongoDB is unreachable, failing over, or shutting down, API requests return 503 with `Retry-After: 5` and a friendly message, and `/api/health` returns 503 `{"status":"degraded"}`. `/api/health` returns `{"status":"ok"}`, or HTTP 503 `{"status":"degraded"}` once the scheduler has been running for 2 minutes without any instance completing a tick in the last 2 minutes. Set `TRUST_PROXY` to the number of proxy hops (for example `1`) or the trusted proxy's exact IP address or CIDR range so Express can validate the proxy's `X-Forwarded-Proto` and other forwarded headers; configure the entry proxy to overwrite client-supplied forwarded headers and later proxies to append to the trusted chain. Do not trust networks that include untrusted clients. In production, if `TRUST_PROXY` is unset when a request carries `X-Forwarded-For`, the server logs a one-time warning; such requests are not treated as secure.

The local servers start even when MongoDB Atlas cannot be reached and retry the database connection every five seconds. If Wi-Fi or internet access drops, the app remains open on localhost, but account and task data needs MongoDB and will be unavailable until the database connection returns.

If Vite starts before the API is listening, the browser retries its initial session check for several seconds. If the API is still unavailable, the sign-in page shows a connection error and a **Retry connection** button.

When switching from WSL to Windows in the same checkout, stop the WSL dev server and run `switch-to-windows.cmd` from the repository root. It removes the workspace links created by WSL and reinstalls Windows-native dependencies. Do not run Windows and WSL installs against the same `node_modules` at the same time.

## Build and run in production

Build the client from the repository root, then start the Express server. When `build/` exists, Express serves both the built frontend and API from the same port (default `3001`).

Windows PowerShell:

```powershell
npm.cmd run build
$env:NODE_ENV = 'production'
npm.cmd start
```

Linux/macOS:

```sh
npm run build
NODE_ENV=production npm start
```

The client build is written to the repository-root `build/` folder, which is ignored by Git. Building requires dev dependencies (`vite` is a dev dependency), so run `npm ci` without `--omit=dev` in the build step. Generate it in the deployment pipeline or deploy it as a build artifact alongside the server; a source checkout by itself does not include the build. Configure `MONGODB_URI` and a high-entropy `JWT_SECRET` through the server environment or a secret manager. Configure the reverse proxy to terminate TLS and redirect HTTP to HTTPS; set `TRUST_PROXY` to the proxy hop count or address so the app can verify the forwarded HTTPS scheme. Keep the app listener private to the proxy. The app rejects requests that are not secure in production.

## Automated tests

Run the server and client regression tests from the repository root:

```sh
npm test
```

Both suites use Node.js's built-in test runner and do not require a MongoDB connection. Both suites run serially (`--test-concurrency=1`, one test file at a time) to keep CPU and memory use predictable; `npm test` still runs every server and client test. GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, and `npm run build` on every push and pull request using the Node version in `.nvmrc`. The default branch is `master`.

The [architecture and dependencies PDF](./task_keeper_architecture_dependencies.pdf) is generated from the current source and package manifests. Regenerate it with:

```sh
npm run docs:pdf
```

## Working with AI agents

[AGENTS.md](./AGENTS.md) summarizes commands, conventions, UI rules, and pitfalls for AI coding agents such as Codex or Copilot.

The repository-shared [task_keeper control skill](./.github/skills/task-keeper-control/SKILL.md) provides a safe, browser-first workflow for frontend testing and task management.

## Features

- User registration and login with bcrypt password hashes, signed HTTP-only JWT cookies, rate-limited authentication endpoints (per client IP, plus a limit of 10 failed sign-ins per 15 minutes per email and IP, plus a per-email ceiling of 50 failed sign-ins per hour that does not apply to a browser that has already signed in to that account, recognized by a signed, HTTP-only `task_keeper_device` cookie), HS256-pinned sessions that end after 7 days without use (renewed while the app is used, up to 30 days after the last password sign-in), and Origin checks on unsafe requests (requests without a matching `Origin` header are rejected, so non-browser API clients must send one). New passwords must contain at least 10 characters and no more than 72 UTF-8 bytes, matching bcrypt's input limit. Sign-in also accepts legacy passwords up to 128 characters; bcrypt only verifies their first 72 UTF-8 bytes.
- Hardened response headers (strict CSP, `X-Frame-Options: DENY`, nosniff, Referrer-Policy, Permissions-Policy, COOP/CORP, `Cache-Control: no-store` on `/api`, HSTS in production). Built files under `build/assets/` are content-hashed and cached for a year; `index.html` and `sw.js` are revalidated on every load. Push registration is capped at 20 browsers per account with validated keys and credential-free endpoints. Optional Redis-backed shared rate limits (authentication, session checks, signed-in API, and health checks) across API instances, plus a short-lived per-user cache for task lists, Agenda, Calendar ranges, history, notifications, and notification settings. Cached responses expire after 10 seconds and are invalidated after relevant writes; without Redis, API reads go directly to MongoDB and rate limits remain in process memory.
- Per-user tasks with title, notes, local due time, and IANA timezone; one-time tasks include a selected local calendar date and do not repeat. Search active and archived tasks by title or notes. Notes longer than four lines (or about 320 characters) are clamped on task cards behind **Show more**. The task name and notes fields show a character count (for example `96/120`) once they are within 20% of their limit. An expired or completed one-time task stays closed when edited without a schedule change. Completed one-time tasks remain marked **Completed** on their task card even if their history entry is deleted; changing the schedule clears that state and creates a new occurrence.
- One-time and recurring daily, weekly, monthly, and yearly schedules.
- Timezone-aware scheduling that retains the local due hour across daylight-saving time changes; nonexistent local times shift forward by the clock gap (for example, 02:30 becomes 03:30), including when a timezone skips a calendar date. Repeated local times use their first occurrence.
- History keeps each occurrence's original timezone when a task's schedule is edited. When a task's timezone differs from the device's, the edit form offers to switch it.
- Monthly dates that do not occur in a month (for example, the 31st in February) shift to that month's last day and create a schedule-adjustment notification.
- Yearly tasks reject February 29 and invalid calendar dates.
- Completion on or after an occurrence's local due day, 30-minute snoozes (capped at the end of the occurrence's scheduled local due day and at 24 hours ahead; a task already snoozed to that limit says so), and missed occurrences that remain actionable until completed or their scheduled local due day ends. Open missed occurrences get repeat reminders every 10 minutes (paused during snooze), then advance automatically when that day ends. Each missed occurrence has a single reminder notification: snooze-expiry reminders and repeats refresh it (marked unread and moved to the top) instead of adding another one. Email goes out for the first reminder and for snooze-expiry reminders only; 10-minute repeats send browser push only, so one forgotten task cannot use up the daily email limit. One-time tasks cannot be created, or rescheduled, more than a minute in the past (`Choose a time in the future.`); editing a task whose past schedule is unchanged is still allowed. Editing without changing the schedule preserves an actionable missed occurrence and clears its snooze, and does not recreate an already completed occurrence, even if its history was deleted. History shows recorded snooze times and completion times for each occurrence; completing, snoozing, editing, archiving, or restoring a task makes its affected active occurrence visible again if its history was deleted. Deleting a history entry never deletes an active task. The History page can show all, only completed, or only missed entries. History pagination uses a stable cursor; archive and restore are also supported.
- In-app reminders appear in the paginated Notifications view and as a toast while signed in (checked every 15 seconds; longer messages stay up longer, up to 10 seconds). The browser tab title shows the total unread notification count. A reminder whose task occurrence is still open and due today shows **Complete** (and, once due or missed, **Snooze 30m**) on the Notifications page. If Complete or Snooze fails because the task was already completed elsewhere or has moved on, the lists reload and a short message says so. A hidden tab only checks for new notifications (so browser alerts still fire); tasks, history, and the Agenda/Calendar reload when the tab becomes visible or the network returns, and an offline note shows while offline. Each poll refreshes only the open view (My tasks, the first History page, Agenda, or Calendar), and a view reloads when it is opened, even when in-app reminders are disabled; unchanged data does not re-render. After permission is granted, native browser alerts appear for due-task reminders while task_keeper is open; this does not require VAPID keys. When the server has VAPID keys configured, the Reminders panel (at the top of the Notifications page) can enable background push, toggle the account preference, and register or remove the current browser. Signing out removes that browser's push subscription on a best-effort basis; a failed cleanup never blocks sign-out, and sign-out invalidates the account's sessions on every device. The notification poll uses a stable 15-second interval (the sign-in load fetches everything once, and the poll waits while that load runs), reminders are attempted once per poll, the saved view is stored per user in session storage, and notification clicks only open same-origin relative paths. Each account can keep up to 500 tasks, and each occurrence keeps its last 50 snooze entries. When email is configured, the Reminders panel shows an Email switch; new accounts start with email reminders off, while accounts without a stored email preference are treated as email off. Each user is capped at `EMAIL_DAILY_LIMIT` emails per rolling 24 hours, counted from a send log that no user action can clear (deleting notifications or history does not reset it). A 10-minute repeat for a missed occurrence replaces only the push delivery, preserving any pending email from the first or snooze-expiry reminder; a snooze-expiry reminder replaces earlier deliveries for both channels. Delivery records are only created for channels the server has configured (SMTP or VAPID keys), and records stuck waiting for 30 days are removed. Deliveries are sent for up to 5 users at a time. Notifications expire 90 days after creation, and finished (sent, cancelled, or permanently failed) deliveries expire 30 days after their last update.
- Tasks, History, and Notifications show "Loading …" or a "Couldn't load … Retry" panel until loaded (the Calendar shows its Retry panel when the displayed month fails). Task actions disable their buttons while the request runs to prevent double-taps, the task form asks "Discard your changes?" before closing with unsaved edits, disabled Complete buttons show helper text ("Can be completed on the due day"), form fields are 16px on small screens to prevent iOS zoom, and the Calendar day view moves focus to its heading and back to the day on return. Task time zones are stored in canonical IANA form (`america/new_york` becomes `America/New_York`). Logout revokes the session only if the token is still current, and History offset paging rejects offsets above 10000 (clients use cursors).
- MongoDB-backed notification delivery outbox with explicit waiting for missing email/push configuration, exponential-backoff retries for retryable failures, per-subscription progress tracking for push, and cancellation of stale deliveries when their reminder is no longer actionable. An email send with an uncertain outcome after dispatch begins is cancelled rather than retried, avoiding duplicate messages. A cancellation that wins before dispatch starts prevents the send; an external provider call already started cannot be recalled and may finish after a task edit or archive. A failed push subscription does not prevent attempts to other browsers; if every attempted subscription has expired and none previously succeeded, the delivery fails instead of being reported as sent. Delivery runs independently of the reminder scheduler so slow providers do not hold up scheduling.
- Permanent deletion of archived tasks, history entries, and notifications.
- The seven-day Agenda groups upcoming task occurrences by the viewer’s local date, shows each task’s notes (up to three lines), shows times in the viewer’s time zone (adding the task’s own time when its saved zone differs), and offers Complete or Snooze when that occurrence can be acted on.
- A separate, indented **Calendar** item appears directly below **Agenda** in the sidebar. It shows scheduled tasks in a month grid, including recurring schedules and adjusted month-end dates, with controls to browse previous and next months. Recurring projections begin when the current schedule took effect, so an edited schedule is not projected onto earlier dates, while past results stay on the dates they happened. **Today** opens the current day's task list; selecting any date opens its task list and lets you create a one-time task for that date. The selected app section, calendar month/day, and archived-task view are restored after reloads in the same browser tab.
- Archived tasks cannot be edited, completed, or snoozed, including from stale browser tabs. Archived schedules skip pending slots that fall during the archive period; restoring does not backfill those slots as missed history. Foreground notification polling fetches new unread notifications incrementally rather than rescanning the entire unread history.
- Clear history removes completed and past missed entries, and hides still-active missed entries without changing the task. Linked notifications and delivery records are deleted; clear notifications removes all notifications and their associated delivery records. Clearing a large history or many notifications and permanently deleting a task with a long history run in batches of 1,000 records.
- Responsive layout with dark mode as the default for new visitors and a saved light/dark theme switch on the sign-in, sign-up, and signed-in pages.
- Task dialogs keep keyboard focus within the dialog, close with Escape, and restore focus to the control that opened them. Editing and closing are disabled while a save is in progress.

## Environment variables

Required:

| Variable | Description |
| --- | --- |
| `MONGODB_URI` | MongoDB connection URI. Keep Atlas credentials private. |
| `JWT_SECRET` | High-entropy session-token signing secret; at least 32 characters and 128 estimated bits of entropy, with no repeated, sequential, or placeholder patterns (see step 6 above). Generate with `openssl rand -base64 48`. |

General:

| Variable | Default | Description |
| --- | --- | --- |
| `MONGODB_DATABASE` | URI database name, or `task_keeper` | Literal database name to use; do not URI-encode it. |
| `DB_POOL_MAX` | `10` | MongoDB maximum connection-pool size. |
| `DB_SERVER_SELECTION_TIMEOUT_MS` | `10000` | How long the MongoDB driver waits to find a server before failing an operation. |
| `PORT` | `3001` | API listen port. In development, the Vite proxy targets port 3001; change `client/vite.config.js` too if you change it. |
| `HOST` | all interfaces | Optional bind host for the API and Vite development server; set to `127.0.0.1` to restrict local development to this machine. |
| `TRUST_PROXY` | `loopback` for `npm run dev`, otherwise unset | Trusted proxy IPs or CIDR ranges, `loopback`, or a number of proxy hops (for example `1`) for client IP detection; an empty value or `false` disables trust. Only trust proxies that overwrite forwarded headers. Never use `true`: it trusts every forwarded header, so clients can spoof their IP and bypass rate limits (the server warns at startup). Use a hop count such as `1` or your proxy's address range. |
| `API_RATE_LIMIT` | `600` | Maximum signed-in API requests per user per minute. Separately, registration and sign-in are limited to 10 requests per minute per IP, failed sign-ins (wrong credentials only; outages and validation errors do not count) to 10 per 15 minutes per email and IP (plus 50 per hour per email), session checks (`/api/auth/me`) to 120 per minute per IP, and health checks to 60 per minute per IP. |
| `NODE_ENV` | unset | Set to `production` to enable secure-only session cookies and the `Strict-Transport-Security` header. Requests must be HTTPS as seen through a trusted proxy; configure the proxy to redirect HTTP to HTTPS and keep the app listener private. The server warns at startup if it serves the built frontend without this setting. |
| `ENV_FILE` | project `.env` | Optional path to the environment file. |
| `REGISTRATION_ENABLED` | `true` | Set to `false` (any case) to close sign-ups: `POST /api/auth/register` returns 403 `New sign-ups are closed.` Existing accounts can still sign in. |
| `EMAIL_DAILY_LIMIT` | `50` | Maximum emails sent per user in any rolling 24 hours (positive integer; invalid values fall back to 50). Over the cap, the delivery is cancelled with `Daily email limit reached`. |
| `APP_URL` | unset | The app's public web address (http or https), linked from the footer of reminder emails. Without it, the footer only explains how to turn reminder emails off. |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL for shared rate limits and short-lived API read caching. Set a different URL for hosted Redis (use an authenticated `rediss://` URL, keep port 6379 off public networks, and never publish it from `compose.redis.yml`), or leave it empty to disable Redis. If Redis is unavailable, the API uses its local fallbacks. |

Optional email settings: `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_SECURE`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, and `EMAIL_FROM`. Email is enabled only when the host, a valid port, and `EMAIL_FROM` are set; `EMAIL_SMTP_USER` and `EMAIL_SMTP_PASSWORD` must be set together or both left out. When `EMAIL_SMTP_SECURE` is `true`, SMTP uses implicit TLS (typically port 465). Otherwise, the client requires STARTTLS and fails delivery if the server does not offer or complete it (typically port 587). When email is configured, each user turns email reminders on with the **Email** switch under **Reminders** on the Notifications page; new accounts start with it off.

Optional push settings: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`. Push needs both keys; `VAPID_SUBJECT` defaults to `mailto:admin@example.com`, so set it to your own `mailto:` or `https:` contact. Generate a key pair with:

```sh
npx web-push generate-vapid-keys
```

Foreground browser alerts require notification permission, a service worker, and In-app reminders enabled. Background push requires HTTPS (except localhost), user permission, a service worker, a browser subscription, and server VAPID configuration. If the server's VAPID keys change, the Reminders panel shows background push as not set up in that browser, and enabling it again replaces the old subscription. Email and background push wait for missing server configuration and resume when it is available; retryable delivery failures use bounded retries. Email failures where the message clearly never reached the server (DNS, sign-in, or connection-refused errors) are retried; a failure after sending began is not retried when acceptance is uncertain, to prevent duplicate email. A push subscription endpoint registered to one account cannot be claimed by another. In-app reminders continue to work.

See [overview.md](./overview.md) for detailed architecture, data model, API routes, dependencies, and scheduler behavior.
