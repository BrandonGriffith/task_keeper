# task_keeper Project Overview

## Purpose

`task_keeper` is a personal-first task manager. It helps people schedule one-time tasks and daily, weekly, monthly, and yearly routines, records whether individual scheduled occurrences were completed or missed, and creates reminders when an occurrence becomes due.

The application is written in JavaScript and Node.js. It consists of a React browser client, an Express API, MongoDB persistence, and optional Redis-backed authentication rate limiting and short-lived API read caching. The API process also runs the background scheduler that creates occurrences and dispatches notifications.

## Contents

- [Current technology and requirements](#current-technology-and-requirements)
- [Features and behavior](#features-and-behavior)
- [Architecture and repository layout](#architecture-and-repository-layout)
- [MongoDB data model](#mongodb-data-model)
- [API overview](#api-overview)
- [Background scheduler](#background-scheduler)
- [Dependencies](#dependencies)
- [Configuration](#configuration)
- [Local development and production](#local-development-and-production)
- [Scripts](#scripts)
- [Known gotchas](#known-gotchas)
- [Product scope](#product-scope)

## Current technology and requirements

- Node.js 22.12 or newer and npm.
- A MongoDB replica set, either MongoDB Atlas or a local replica-set deployment. The application uses multi-document transactions.
- Redis is optional; when available it shares authentication rate limits across API instances and caches per-user task lists, history, notifications, and notification settings for up to 10 seconds.
- React 19 and Vite 8 for the browser client.
- Express 5 for the API.
- MongoDB Node.js driver 7 for persistence.

Vite 8 and `concurrently` 10 require Node.js 22.12 or later (MongoDB driver 7 alone needs 20.19). A standalone local `mongod` is not sufficient for the app's transaction-based task and reminder operations.

## Features and behavior

### Accounts and sessions

- Account registration, sign-in, session lookup, and sign-out.
- Email addresses are trimmed and normalized to lowercase.
- New passwords must contain at least 10 characters and no more than 72 UTF-8 bytes, matching bcrypt's effective input limit; they are stored as bcrypt hashes. Sign-in also accepts legacy passwords up to 128 characters, although bcrypt only verifies their first 72 UTF-8 bytes.
- Authentication uses a signed JSON Web Token in an HTTP-only cookie. The cookie is `SameSite=Lax`, valid for seven days, and marked `Secure` in production.
- Unsafe HTTP methods require a valid `Origin` header whose host (including port) matches the request host or the first `X-Forwarded-Host` supplied by a proxy trusted by Express, providing CSRF protection in addition to the cookie's `SameSite` setting. Reverse proxies must overwrite `X-Forwarded-Host` with the original host.
- Registration and login are limited to 10 requests per minute per client IP as reported by Express, and failed sign-ins are additionally limited to 10 per 15 minutes per account (keyed on a hash of the email), so spreading guesses over many IPs does not help; `/api/auth/me` is limited to 120 per minute per IP. Session JWTs are signed and verified with HS256 only. Startup rejects a `JWT_SECRET` shorter than 32 characters or with less than 128 estimated bits of entropy. Responses carry a strict CSP, COOP/CORP, `Cache-Control: no-store` on `/api`, and (in production over HTTPS) HSTS. Production requests that Express does not recognize as secure are rejected; the reverse proxy must redirect HTTP to HTTPS, set trusted forwarded headers, and keep the app listener private. Push subscriptions are capped at 20 per account, require base64url keys, and reject endpoints with embedded credentials or fragments. At startup the server warns about serving the build without `NODE_ENV=production` and `TRUST_PROXY=true`. Signed-in API routes are limited to 600 requests per minute per user (`API_RATE_LIMIT`) and `/api/health` to 60 per minute per IP. Logout bumps a per-user `tokenVersion`, which invalidates the account's sessions on every device; login always performs a password hash comparison so unknown emails take the same time. `npm run dev` trusts loopback proxies, and Vite replaces client-supplied forwarding headers with the connection details. An explicit `TRUST_PROXY` overrides this default (an empty value disables proxy trust). Otherwise, set `TRUST_PROXY` to trusted proxy addresses or CIDR ranges when running behind a proxy that overwrites forwarded headers; direct connections leave it unset. Loopback trust assumes local processes are trusted. `REDIS_URL` enables a shared Redis store across API instances; if Redis is unavailable, the limiter falls back to process-local memory.
- Redis-backed API read caching is scoped by user ID, expires after 10 seconds, and is invalidated after task, history, notification, preference, and scheduler writes. If Redis is not configured or a cache read fails, requests read from MongoDB; if invalidation fails, the 10-second expiry bounds how long a cached response can remain stale. Caching is intended to reduce repeated database reads, not guarantee lower latency in every deployment.
- Authenticated user-data access is scoped to the current user ID; system-wide scheduler operations use separate coordination records.
- Each user document stores their in-app, system-push, and email notification preferences.

### Task schedules

Tasks have a title, optional notes, frequency, local due time, timezone, and schedule-specific settings.

| Frequency | Schedule |
| --- | --- |
| One time | On one selected local calendar date at the selected time; it does not repeat |
| Daily | Every local calendar day at the selected time |
| Weekly | On a selected weekday at the selected time |
| Monthly | On a selected day of the month at the selected time |
| Yearly | On a selected month and day at the selected time |

Additional scheduling behavior:

- New tasks default to a due time 10 minutes from the current device time; the browser's local timezone is used. A one-time task's date defaults to that suggested time's local date. A recurring task's first occurrence is today if its scheduled time has not passed yet, otherwise it begins at the next matching schedule.
- One-time tasks require a valid local calendar date and create exactly one occurrence; after it is completed, expires, or is skipped while archived, it is not recreated unless its schedule date or time is changed.
- Completing a one-time task records its completion on the task so its active card remains marked **Completed** even if its history entry is deleted. Changing the one-time schedule clears this marker and creates the newly scheduled occurrence.
- Server validation checks required schedule fields, title and notes length, due-time format, timezone identifiers, one-time calendar dates, and valid yearly calendar dates.
- Monthly dates unavailable in a particular month are clamped to that month's final day. For example, a task scheduled on the 31st occurs on February's final day. The app records the adjustment and creates a schedule-adjustment notification.
- February 29 is excluded from yearly schedules.
- Scheduled local dates and times use the schedule's IANA timezone. Recurrences keep the local due hour stable across daylight-saving transitions; if a scheduled local time falls in a clock gap, it shifts forward by the gap (for example, 02:30 becomes 03:30), including a skipped calendar date. A repeated local time uses its first occurrence.
- Users can create, edit, complete, snooze, archive, and restore tasks. The active and archived task lists can be searched by task title or notes.
- The Agenda view groups open occurrences due within the next seven days by the viewer's local date, shows scheduled times in each task's timezone, and includes still-actionable occurrences from their current local due day. Its Complete and Snooze actions follow the same rules as task cards. A separate, indented Calendar item appears directly below Agenda in the sidebar; it displays scheduled one-time and recurring task dates in a navigable month grid, with due times shown in each task's saved timezone. Recurring projections begin when the current schedule took effect, so an edited schedule is not projected onto earlier dates. The Today button opens the current day's task list, and selecting any date opens task cards with the same available actions, plus a New task action prefilled as a one-time task for that date. The selected section, calendar month/day, and archived-task view are restored after reloads in the same browser tab.
- Task dialogs keep keyboard focus inside, close with Escape, and restore focus to the opening control. Their fields and close controls are disabled while a save is in progress.
- Editing a task clears snoozes, supersedes obsolete open occurrences, and replaces future occurrences for the old schedule while preserving completed history. An unchanged schedule preserves an actionable missed occurrence and does not recreate a completed slot, even if its history was deleted.
- Archiving hides a task from the active list without deleting its occurrences or history, prevents edits and completing or snoozing its occurrences, and cancels undelivered reminder deliveries for its open occurrences. Pending slots due while archived are skipped rather than recorded as missed; restoring resumes recurring schedules without backfilling the archived period, while a one-time slot skipped during archive stays skipped. Archived tasks can be permanently deleted, along with their occurrences, linked notifications, and delivery records.
- Individual history entries and in-app notifications can be deleted from their respective views, and each view can be cleared in full. Deleting a history entry never deletes an active task occurrence: a still-active missed occurrence is hidden from history, while completed and superseded occurrences are removed. Linked notifications and delivery records are deleted; clearing notifications removes all of the user's notifications and associated delivery records.

### Occurrences, missed work, and history

A task is the schedule; an occurrence is one scheduled instance. A one-time schedule creates one occurrence and is never advanced automatically; if the user changes its date or time after it closes, a new occurrence is created while prior occurrences remain in history. Recurring tasks continue to create occurrences according to their schedule. Occurrence documents keep snapshots of the task title, timezone, and due instant, plus lifecycle state, snooze state and event times, and reminder timestamps. History uses the timezone saved with each occurrence so editing a task's timezone does not change how earlier dates are displayed.

- New occurrences start as `pending`.
- When a due time passes without completion or an active snooze, the scheduler marks the occurrence `missed`, records `missedAt`, and creates a reminder. A pending occurrence already snoozed is skipped until the snooze expires.
- Open missed occurrences generate another reminder every 10 minutes from the last reminder. Snoozing pauses repeats until the snooze expires; the snooze-expiry reminder restarts the interval. The scheduler checks every 15 seconds, so reminders can arrive just after the 10-minute boundary. Completing the occurrence stops reminders.
- A missed occurrence remains in history and its notifications remain available, but it stops blocking the active task and repeat reminders when its own local due day ends. The scheduler recalculates the boundary from the task's current schedule and timezone, correcting missing or stale persisted expiries before superseding; this also protects restart recovery from outdated timestamps. Backlog recovery does not recreate later occurrences that were already generated or completed, including entries removed from history.
- Pending or missed occurrences can be completed on or after their due day in the occurrence's timezone, but not early. Completing a recurring occurrence advances the task to its next open occurrence; completing a one-time occurrence closes its schedule.
- Each snooze click adds 30 minutes to the later of the existing snooze deadline or the current time. The task card shows the updated deadline, and the scheduler creates a follow-up reminder when it arrives.
- History shows each recorded snooze time and the completion time for completed occurrences. Snooze times are recorded from the change that introduced this field onward; older occurrences have no snooze event times to display.
- Editing a task clears snoozes and retains an actionable missed occurrence when the schedule is unchanged. Otherwise, already-due open occurrences are superseded, with missed occurrences retained in history. Future occurrences for the old schedule are removed and replaced with the edited schedule.
- The history view lists completed and missed occurrences newest first and uses a stable `(dueAt, _id)` cursor for pagination. The API continues to accept offset pagination for compatibility. Deleting an active missed entry hides it from history without changing the occurrence that keeps its task actionable.
- Completing, snoozing, editing, archiving, or restoring a task makes its affected active occurrence visible in history again if that entry was previously hidden by a history deletion. History remains an occurrence record, not a log of every task-field change.
- Archived tasks remain in the database, so their history remains accessible.

### Notifications

The application supports three notification channels:

1. **In-app and foreground browser alerts:** Durable notification documents are stored in MongoDB and displayed in the paginated Notifications view. While signed in, the browser checks for new notifications and refreshes tasks and history every 15 seconds, including when in-app reminders are disabled; the Agenda or Calendar refreshes while open. The browser tab title shows the total unread notification count. After the user grants browser notification permission, due-task reminders appear as native browser alerts while task_keeper is open. If alerts have not been enabled, a toast appears while the app tab is visible. Foreground alerts use the service worker and require In-app reminders to be enabled; they do not require VAPID configuration. Foreground and background alerts use the same notification tag so overlapping delivery replaces the existing alert instead of showing a duplicate.
2. **Email:** Optional delivery through SMTP using Nodemailer.
3. **Background browser push:** Optional Web Push delivery using VAPID, the browser Push API, and a service worker. The Reminders panel manages the account preference and current browser subscription. Signing out removes that browser's subscription from the account and unsubscribes it locally. This can deliver while the app tab is closed.

Email remains an optional server-side integration without UI controls. Background push is available in the Reminders panel when VAPID keys are configured: users can toggle the account preference and register or remove the current browser. Missing server configuration leaves delivery waiting until it is available; retryable failures use backoff. An SMTP failure after dispatch begins is cancelled rather than retried if the server's acceptance is uncertain, to avoid duplicate email. In-app reminders remain available either way. Foreground browser alerts require notification permission, a service worker, and In-app reminders enabled. Background browser push requires HTTPS (localhost is allowed), browser notification permission, a service worker, a registered subscription, and configured VAPID keys. Push endpoints are validated against supported secure browser notification services, and an endpoint already registered to an account cannot be claimed by another account.

Foreground polling uses transactionally assigned per-user sequence numbers to fetch new unread notifications without rescanning old unread pages. Deploy all API instances together when upgrading to this sequence-based feed.

External notification deliveries use separate MongoDB documents with `pending`, `waiting_for_configuration`, `sending`, `sent`, `failed`, or `cancelled` state, retry time, attempt count, and last error. Missing email or push configuration leaves a delivery waiting without consuming an attempt; it becomes eligible again when that channel is configured. Retryable failures use exponential backoff and stop after five attempts. SMTP failures after dispatch starts are cancelled rather than retried when acceptance is uncertain, to avoid duplicate email. Stale `sending` records are reclaimed after five minutes while attempts remain; a stale record already at the attempt limit is marked failed without another send. Deliveries are cancelled if their reminder occurrence is no longer actionable or its task is archived, provided cancellation wins before the worker marks the send as started. An external provider call already started cannot be recalled and may finish after a task edit or archive. Push deliveries attempt other browsers even if one fails and record each successfully served subscription so a later retry skips it. If all attempted subscriptions have expired and none previously succeeded, the delivery fails rather than being marked sent. A process crash between push-provider acceptance and recording success can still result in a duplicate push. Expired subscriptions that return HTTP 404 or 410 are removed.

## Architecture and repository layout

The root package uses npm workspaces to coordinate the client and server:

```text
.
├── client/
│   ├── public/
│   │   ├── apple-touch-icon.png
│   │   ├── favicon.ico, favicon-16x16.png, favicon-32x32.png
│   │   ├── icon.svg
│   │   ├── sw.js
│   │   └── theme-init.js
│   ├── test/
│   │   ├── api.test.js
│   │   ├── feeds.test.js
│   │   ├── hooks.test.js
│   │   ├── notificationSettings.test.js
│   │   ├── push.test.js
│   │   ├── serviceWorker.test.js
│   │   ├── sessionGuard.test.js
│   │   ├── taskForm.test.js
│   │   ├── theme.test.js
│   │   ├── userPreferences.test.js
│   │   └── viewPreferences.test.js
│   ├── src/
│   │   ├── api.js
│   │   ├── App.jsx
│   │   ├── calendarDates.js
│   │   ├── components/   (AgendaView, AuthScreen, CalendarView, NotificationSettings, TaskCard, TaskForm, ThemeFooter)
│   │   ├── hooks/        (useAgenda, useAuthSession, useCalendar, useHistory, useNotifications, useTasks)
│   │   ├── lib/format.js
│   │   ├── feeds.js
│   │   ├── main.jsx
│   │   ├── notificationSettings.js
│   │   ├── push.js
│   │   ├── sessionGuard.js
│   │   ├── theme.js
│   │   ├── userPreferences.js
│   │   ├── viewPreferences.js
│   │   └── styles.css
│   ├── index.html
│   └── package.json
├── server/
│   ├── src/
│   │   ├── app.js
│   │   ├── auth.js
│   │   ├── config.js
│   │   ├── db.js
│   │   ├── deliveryRetry.js
│   │   ├── errors.js
│   │   ├── index.js
│   │   ├── notifications.js
│   │   ├── occurrences.js
│   │   ├── pushDelivery.js
│   │   ├── redis.js
│   │   ├── recurrence.js
│   │   ├── requestSecurity.js
│   │   ├── scheduler.js
│   │   ├── shutdown.js
│   │   ├── tasks.js
│   │   └── validation.js
│   ├── test/
│   │   ├── auth.test.js
│   │   ├── config.test.js
│   │   ├── db.test.js
│   │   ├── deliveryRetry.test.js
│   │   ├── devProxy.test.js
│   │   ├── errors.test.js
│   │   ├── https.test.js
│   │   ├── notifications.test.js
│   │   ├── occurrences.test.js
│   │   ├── pushDelivery.test.js
│   │   ├── recurrence.test.js
│   │   ├── redisInvalidate.test.js
│   │   ├── requestSecurity.test.js
│   │   ├── scheduler.test.js
│   │   ├── schedulerResilience.test.js
│   │   ├── shutdown.test.js
│   │   ├── tasks.test.js
│   │   └── validation.test.js
│   └── package.json
├── .github/workflows/ci.yml
├── .gitignore
├── .nvmrc
├── AGENTS.md
├── compose.redis.yml
├── package.json
├── package-lock.json
├── README.md
└── overview.md
```

`AGENTS.md` is the quick-start for AI coding agents (commands, conventions, pitfalls). `overview.md` is the full reference.

### Client

- `client/src/App.jsx` is the app shell: it owns the active page, view-preference saving, theme, and the task action handlers (complete, snooze, archive, restore, delete, save), and composes the components and hooks below. Email remains a server-side integration without UI controls.
- `client/src/components/` holds the views: `AuthScreen`, `TaskForm` (new/edit dialog, timezone-aware, with an inert background while open), `TaskCard`, `AgendaView` (seven-day Agenda), `CalendarView` (monthly Calendar and the day view), `NotificationSettings` (reminder settings, foreground alerts, background push controls), and `ThemeFooter`.
- `client/src/hooks/` holds state extracted from the shell: `useAuthSession` (sign-in/out, expiry, startup retry), `useNotifications` (the 15-second poll, toasts, foreground alerts, push), `useTasks`, `useAgenda`, `useCalendar`, and `useHistory`. Each data hook guards against stale responses with a generation counter, and the poll uses a ref plus a stable interval.
- `client/src/lib/format.js` and `client/src/calendarDates.js` contain shared date/format and Calendar grid helpers.
- `client/public/theme-init.js` sets the theme before first paint without an inline script, and `client/public/sw.js` handles push and only opens same-origin relative notification URLs.
- `client/src/feeds.js` loads cursor-paginated history and notification pages, including unread notifications used by foreground alerts.
- `client/src/api.js` is the same-origin JSON API helper; it includes session cookies and normalizes network and server errors for the UI.
- `client/src/viewPreferences.js` validates and stores the active section, Calendar month/selected date, and archived-list mode in `sessionStorage` so they can be restored after a reload in the same tab.
- `client/src/main.jsx` mounts React.
- `client/src/push.js` converts the server's base64url VAPID key for the browser Push API; `client/test/` covers the conversion.
- `client/src/styles.css` contains the responsive application styling and light/dark color palettes.
- Dark mode is the default when no browser theme preference is saved. The theme toggle appears at the bottom of the sign-in/sign-up screen and each signed-in page; the selection is saved in browser local storage (`theme`), applied as `data-theme` on `<html>`, and reflected in the browser's theme-color metadata.
  - The control is an accessible checkbox with `role="switch"` and the label "Dark mode", inside `<footer class="theme-footer">`.
  - The footer is in normal document flow on every viewport (it sits after the page content). It must not be `position: fixed` or sticky: that previously covered content or hid the switch on mobile.

#### Design system (`styles.css`)

- Colors are CSS custom properties on `:root`, with dark overrides under `:root[data-theme='dark']`. Base tokens: `--green`, `--ink`, `--muted`, `--line`, `--paper`, `--canvas`, `--surface`.
- Accent tokens: `--accent-teal`, `--accent-blue`, `--accent-violet`, `--accent-amber`, `--accent-coral` plus `*-soft` backgrounds. Task cards cycle teal/blue/violet/amber through `--task-accent`; missed tasks use coral. History and Notifications nav tabs use blue and violet.
- Prefer these tokens (with `color-mix`) over hard-coded hex values so both themes stay consistent.
- Dark mode uses a near-black canvas and gray (not white) text, while keeping colored accents.
- The mobile layout is a single column at `max-width: 740px` with a compact header (brand and sign-out on one row, nav on the next). Avoid shrinking it into a narrow "box".
- `client/public/sw.js` handles push events and notification clicks.
- `client/index.html` is the Vite HTML entry point.

### Server

- `server/src/index.js` checks runtime configuration, opens the HTTP listener, retries the MongoDB connection until available, starts the scheduler after MongoDB connects, and drains an active scheduler tick before closing services on shutdown.
- `server/src/app.js` configures Express, JSON parsing, cookies, the database health check, API routers, and production static-file serving.
- `server/src/auth.js` implements registration/login/logout/session lookup, password hashing, signed cookies, authentication middleware, and rate limiting.
- `server/src/db.js` owns the MongoDB client lifecycle, selected database, and startup index creation.
- `server/src/redis.js` owns the optional Redis client lifecycle, shared authentication rate-limit store, and short-lived per-user read cache. Authentication limits fall back to process-local memory; cache failures bypass Redis and use MongoDB.
- `server/src/tasks.js` implements task/occurrence APIs, including the user-scoped Calendar range endpoint, response mapping, ownership checks, and lifecycle updates.
- `server/src/recurrence.js` calculates timezone-aware first and subsequent occurrences and projects schedules into date ranges.
- `server/src/scheduler.js` fills the occurrence schedule, creates initial, snooze-expiry, and 10-minute repeat reminders for open missed occurrences, revalidates missed-expiry timestamps, and processes email/push delivery documents.
- `server/src/deliveryRetry.js` calculates notification delivery retry states and delays; `server/src/pushDelivery.js` tracks successful push subscriptions across retries.
- `server/src/shutdown.js` runs ordered shutdown cleanup steps without skipping later resources after a failure.
- `server/test/` contains the server regression suite; `client/test/` contains client utility tests. Both use the Node.js built-in test runner through `npm test`; server tests run serially (`--test-concurrency=1`) to limit resource use.
- `server/src/notifications.js` implements notification queries, read state, preferences, and push subscriptions.
- `server/src/validation.js` validates task input and calendar constraints.
- `server/src/config.js` loads `.env` and validates required/optional runtime configuration.
- `server/src/errors.js` formats validation, HTTP, and unexpected errors as JSON responses.

## MongoDB data model

The server uses the official MongoDB Node.js driver directly. Documents use UUID strings as `_id` values and camelCase fields internally. API response mapping preserves the existing frontend's snake_case field names where expected. Multi-document task, history, and reminder changes use MongoDB transactions to keep related records consistent. The application creates indexes at startup; there is no SQL migration to run.

### Collections

| Collection | Purpose |
| --- | --- |
| `users` | Email, password hash, user ID, creation time, and embedded notification preferences |
| `tasks` | User-owned schedule definitions (including a one-time local due date and completion timestamp when applicable), timezone, next due instant, and archive state |
| `occurrences` | Scheduled task instances, task-title snapshot, status, due time, completion/missed/superseded and missed-expiry timestamps, snooze state and snooze event times, and last-reminder time |
| `notifications` | In-app notifications and read state; optionally linked to an occurrence |
| `pushSubscriptions` | Browser subscriptions keyed by endpoint and owner |
| `notificationDeliveries` | Retryable per-channel email/push outbox records |
| `schedulerLocks` | Lease used to coordinate a scheduler tick across API instances |

### Indexes

`connectToDatabase()` creates the following indexes:

- Unique normalized user email.
- Task lookup by owner, archive state, and next due time.
- Global scheduler lookup by archive state and next due time.
- At most one open occurrence per task and due instant; completed history may coexist with a newly scheduled occurrence at the same instant after a task edit.
- Occurrence lookup by task/status/due time; by user/history ordering; by status/due/notification state; by status/missed-expiry time; and by status/snooze time.
- Notification lookup by owner and creation time.
- Unique occurrence/kind notification for records linked through `occurrenceId` (schedule-adjustment notifications). Task reminders use `sourceOccurrenceId` and are coordinated by the scheduler lease instead.
- Unique push endpoint and push subscriptions by owner.
- Unique notification/channel delivery and delivery queue lookup by status/retry/update times.

MongoDB does not use relational foreign keys. The API scopes documents by `userId`, and the scheduler uses explicit lookups between user, task, occurrence, notification, and delivery documents. Task archival is logical: it does not delete related documents.

## API overview

All endpoints use the `/api` prefix and return JSON except where noted. In development, Vite proxies API requests to Express. Authenticated routes use the `task_keeper_session` cookie.

### Health and authentication

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Pings MongoDB |
| `POST` | `/api/auth/register` | Creates an account and session |
| `POST` | `/api/auth/login` | Authenticates and starts a session |
| `POST` | `/api/auth/logout` | Clears the session cookie |
| `GET` | `/api/auth/me` | Returns the signed-in user |

### Tasks and occurrences

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/tasks` | Lists active tasks |
| `GET` | `/api/tasks?archived=true` | Lists archived tasks |
| `GET` | `/api/tasks/agenda` | Lists active open occurrences due within the next seven days or still actionable on their local due day |
| `GET` | `/api/tasks/calendar?start_at=...&end_at=...` | Projects active task schedules into a validated calendar range of up to 43 days |
| `POST` | `/api/tasks` | Creates a one-time or recurring task |
| `PATCH` | `/api/tasks/:id` | Updates a task and its open future schedule |
| `DELETE` | `/api/tasks/:id` | Archives a task without deleting history |
| `DELETE` | `/api/tasks/:id/permanent` | Permanently deletes an archived task and its related records |
| `POST` | `/api/tasks/:id/restore` | Restores an archived task |
| `GET` | `/api/tasks/history?limit=100&before_due_at=...&before_id=...` | Lists occurrence history using a stable cursor; limit is 1–200. Offset pagination remains supported for compatibility. |
| `DELETE` | `/api/tasks/history` | Clears visible history: deletes completed and superseded missed occurrences, hides still-actionable missed occurrences, and removes linked notifications and delivery records |
| `DELETE` | `/api/tasks/history/:id` | Deletes a history occurrence or hides an active missed occurrence, and removes linked notifications |
| `POST` | `/api/tasks/occurrences/:id/complete` | Completes an open occurrence |
| `POST` | `/api/tasks/occurrences/:id/snooze` | Snoozes an open occurrence for 30 minutes |

### Notifications and preferences

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/notifications?limit=100&before_created_at=...&before_id=...&unread_only=true` | Lists in-app notifications with an optional stable cursor and unread filter; limit is 1–200. Returns `next_cursor`, total `unread_count`, and the current `notification_sequence`. For incremental polling, `after_sequence` replaces the before cursor and returns newer notifications in sequence order with `next_sequence`; incremental pages return `null` for `unread_count`. |
| `DELETE` | `/api/notifications` | Clears all in-app notifications and their associated delivery records |
| `PATCH` | `/api/notifications/:id/read` | Marks a notification as read |
| `DELETE` | `/api/notifications/:id` | Deletes a notification and its associated delivery records |
| `GET` | `/api/settings/notifications` | Reads preferences and channel availability |
| `PUT` | `/api/settings/notifications` | Updates notification preferences |
| `POST` | `/api/push-subscriptions` | Registers or updates a browser subscription |
| `DELETE` | `/api/push-subscriptions` | Removes the signed-in user's browser subscription |

## Background scheduler

The API process runs the reminder scheduler and delivery worker; neither needs a separate process. Each runs once at startup and then every 15 seconds. A MongoDB lease in `schedulerLocks` prevents concurrent scheduler ticks across API instances; the lease is refreshed while a tick is running and released when the tick finishes. Delivery claims are coordinated separately, so a slow provider does not block scheduling. A tick stops if it loses its lease. A failing task or occurrence is logged and skipped for about five minutes instead of blocking other records. Email and push sends time out after 30 seconds, and each shutdown step is bounded to 30 seconds. A delivery interrupted mid-send is not re-emailed, a push reminder with no registered browser waits and retries without using attempts, and a delivery whose recipient no longer exists is cancelled. Recurring catch-up skips slots whose missed window has already ended.

Each scheduler tick:

1. Creates and extends occurrences for recurring tasks through the rolling seven-day schedule horizon, even when an earlier future occurrence is already open. One-time tasks are created with their sole occurrence and are not advanced.
2. Marks due, unnotified occurrences as missed and creates reminders plus delivery records for enabled external channels.
3. Creates a reminder when a snooze expires. If the occurrence remains missed and open, it gets another reminder every 10 minutes; snoozing pauses that interval and expiry starts it over.
4. Supersedes a missed occurrence when its own local due day ends and ensures that the next scheduled occurrence exists for recurring tasks. A one-time task is closed instead of advanced. The missed history entry and its notifications remain, but the old occurrence no longer blocks the current task or receives repeat reminders. Before superseding, the scheduler reconciles missing or stale expiry timestamps against the task's current schedule and timezone.

The independent delivery worker claims eligible email/push records atomically, dispatches them, and records success or retry state. Active claims are renewed while delivery is in progress and an individual claim ID prevents an old worker from updating a reclaimed delivery.

The API process must remain running for scheduler reminders to be processed. When the app is open and signed in, the browser checks for in-app reminders every 15 seconds. Email and push delivery requires the corresponding server configuration and enabled user preference. Unique task/occurrence and notification/delivery indexes protect their respective records; reminder creation is coordinated by the scheduler lease. Local deployments need replica-set mode for transactions; MongoDB Atlas clusters provide replica-set transaction support.

## Dependencies

The root `package-lock.json` captures exact resolutions. Versions below are the direct dependency versions resolved in the current installed project; `package.json` files declare semver ranges.

### Application dependencies

| Workspace | Package | Resolved version | Purpose |
| --- | --- | ---: | --- |
| `client` | `react` | 19.3.1 | Browser UI and component state |
| `client` | `react-dom` | 19.3.1 | Mounts React into the browser DOM |
| `client` | `vite` | 8.4.2 | Development server and production bundler |
| `client` | `@vitejs/plugin-react` | 6.3.1 | React support in Vite |
| `server` | `express` | 5.3.0 | HTTP server and API routing |
| `server` | `mongodb` | 7.10.0 | MongoDB client and connection pool |
| `server` | `bcryptjs` | 3.0.3 | Password hashing and verification |
| `server` | `jsonwebtoken` | 9.0.3 | Session JWT signing and verification |
| `server` | `cookie-parser` | 1.4.7 | Reads the session cookie |
| `server` | `express-rate-limit` | 8.7.6 | Limits account registration and login rates |
| `server` | `redis` | 6.4.0 | Optional Redis client for shared rate limits and short-lived API read caching |
| `server` | `rate-limit-redis` | 6.0.2 | Redis store for authentication rate limits |
| `server` | `zod` | 4.6.7 | API input validation |
| `server` | `dotenv` | 18.0.10 | Loads local environment variables |
| `server` | `nodemailer` | 10.6.6 | SMTP email delivery |
| `server` | `web-push` | 4.0.0 | VAPID browser push delivery |

### Development dependencies

| Workspace | Package | Resolved version | Purpose |
| --- | --- | ---: | --- |
| root | `concurrently` | 10.1.0 | Runs the frontend and API dev processes together |

The client uses CSS and standard browser APIs. Both workspaces also rely on platform APIs such as HTTP, `Intl.DateTimeFormat`, service workers, notifications, and push subscriptions.

## Configuration

Create a private `.env` file in the project root; `.env` is local configuration and must not be committed. The server loads it from the project root, or from the path specified by `ENV_FILE`.

### Required settings

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI` | MongoDB connection URI, such as an Atlas SRV URI |
| `JWT_SECRET` | High-entropy session-signing secret of at least 32 characters and 128 estimated bits |

### General settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `MONGODB_DATABASE` | URI database name, otherwise `task_keeper` | Literal database name to select; do not URI-encode it |
| `DB_POOL_MAX` | `10` | MongoDB maximum connection pool size |
| `PORT` | `3001` | API port |
| `HOST` | all interfaces | Optional bind host for the API and Vite development server; set to `127.0.0.1` to restrict local development to this machine |
| `TRUST_PROXY` | `loopback` for `npm run dev`, otherwise unset | Trusted proxy IPs or CIDR ranges, `loopback`, or a hop count such as `1` for Express client IP detection; an empty value or `false` disables trust |
| `API_RATE_LIMIT` | `600` | Maximum signed-in API requests per user per minute; `/api/health` is limited to 60 per minute per IP |
| `NODE_ENV` | unset | `production` enables secure-only session cookies and rejects requests Express does not recognize as HTTPS |
| `ENV_FILE` | project `.env` | Optional environment file location |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL for shared authentication rate limits and short-lived API read caching; leave it empty to disable Redis, or use process-local limits and uncached MongoDB reads when Redis is unavailable |

### Optional email settings

`EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_SECURE`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, and `EMAIL_FROM` configure SMTP. Email is considered configured when host, a valid port, and sender are supplied; a password is required if a username is set. When `EMAIL_SMTP_SECURE` is `true`, SMTP uses implicit TLS (typically port 465); otherwise it requires STARTTLS and fails if encryption is unavailable.

### Optional browser push settings

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` configure Web Push. The private key must remain secret. Generate a key pair with `npx web-push generate-vapid-keys`.

## Local development and production

### MongoDB Atlas

1. Create a database user in Atlas with access to the application's database.
2. Add the API server's IP/network to the Atlas Network Access allowlist.
3. Copy the Node.js driver URI from Atlas.
4. Create a private `.env` file; set `MONGODB_URI`, `MONGODB_DATABASE`, and a high-entropy `JWT_SECRET` of at least 32 characters and 128 estimated bits (for example, generate one with `openssl rand -base64 48`).
5. URL-encode any reserved characters in the database username or password used in the connection URI.
6. Keep the private `.env` file from step 4; do not commit or share its contents. The local Redis default is `redis://localhost:6379`; no Redis setting needs to be added to `.env` unless you want to use another Redis server.

7. Install dependencies, start Redis, and run the app. In WSL:

   ```sh
   npm install
   docker compose -f compose.redis.yml up -d
   npm run dev
   ```

   In Windows PowerShell, use `npm.cmd`:

   ```powershell
   npm.cmd install
   docker compose -f compose.redis.yml up -d
   npm.cmd run dev
   ```

   If Docker reports permission denied from WSL, run the Compose command with `sudo`.

The frontend runs at `http://localhost:5173` and the API at `http://localhost:3001`.

**Network exposure:** Both development servers bind to all interfaces by default, so development mode may be reachable by other devices on the network. Use it only on a trusted network. To restrict both servers to the local machine, set `HOST=127.0.0.1` before starting them:

```sh
HOST=127.0.0.1 npm run dev
```

In Windows PowerShell, use `$env:HOST = '127.0.0.1'` before `npm.cmd run dev`.

The API begins listening before connecting to MongoDB and retries an unavailable database connection every five seconds. This keeps the local app available when Wi-Fi or internet access drops, but account and task operations still require the MongoDB database and resume when it is reachable again.

For a single-process production deployment, build the client, then start Express with `NODE_ENV=production`:

```powershell
npm run build
$env:NODE_ENV = 'production'
npm start
```

The production client is built into the repository-root `build/` folder, which Express serves with the API on the configured `PORT` (default `3001`) when the build exists. This folder is ignored by Git and must be generated with `npm run build` on the deployment host or included as a deployment artifact alongside the server. Provide `MONGODB_URI` and `JWT_SECRET` through the server environment or a secret manager. Terminate TLS at a trusted reverse proxy, redirect HTTP to HTTPS, set `TRUST_PROXY` to the proxy's exact address or CIDR range, and keep the app listener private; production requests that Express does not recognize as secure are rejected. Production deployments should also use persistent MongoDB Atlas, restricted network access, backups, and monitoring for the API and scheduler.

## Scripts

Run from the repository root:

| Command | Effect |
| --- | --- |
| `npm run dev` | Starts the API in Node watch mode and the Vite development server |
| `npm run build` | Builds the React client into the repository-root `build/` folder |
| `npm test` | Runs all server tests serially to limit resource use, then the client regression suite |
| `npm run docs:pdf` | Regenerates the architecture and dependencies PDF from the current project manifests |
| `npm start` | Starts the API, MongoDB client, and reminder scheduler |

Run `npm test` for the server and client regression suites and `npm run build` for client build validation. Server tests intentionally use `--test-concurrency=1` to avoid high resource spikes; keep the tests serial when changing the test script. Use the browser-control skill for safe, user-visible workflow checks. Verify API behavior with the running app when the change affects server routes or scheduling.

On Windows, if PowerShell blocks the `npm.ps1` shim, run commands as `npm.cmd run dev`, `npm.cmd run build`, and similar.

## Known gotchas

- `.env` contains private configuration and is git-ignored. Never print, commit, or copy it.
- Date/time bugs are the most likely regressions. Test editing a task after it was snoozed or missed (snooze must clear, stale occurrences must be superseded).
- Users should never see raw server errors. The client shows short friendly messages (`pageError` banner); see `errors.js` for the server side.
- The workspace was not under Git until late in development. If an editor shows "changes … were … Keep/Undo" errors, the editor's change tracking is stale; the file on disk is authoritative.

## Product scope

The current product is a personal task manager. Each account has private tasks; shared tasks, teams, and collaboration are not currently implemented.
