# task_keeper Project Overview

## Purpose

`task_keeper` is a personal-first task manager. It helps people schedule one-time tasks and daily, weekly, monthly, and yearly routines, records whether individual scheduled occurrences were completed or missed, and creates reminders when an occurrence becomes due.

The application is written in JavaScript and Node.js. It consists of a React browser client, an Express API, MongoDB persistence, and optional Redis-backed rate limiting and short-lived API read caching. The API process also runs the background scheduler that creates occurrences and dispatches notifications.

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
- [Continuous integration](#continuous-integration)
- [Scripts](#scripts)
- [Known gotchas](#known-gotchas)
- [Product scope](#product-scope)

## Current technology and requirements

- Node.js 22.12 or newer and npm.
- A MongoDB replica set, either MongoDB Atlas or a local replica-set deployment. The application uses multi-document transactions (snapshot read concern, majority write concern); at startup `connectToDatabase` runs `hello` and refuses a standalone server with a clear error.
- Redis is optional; when available it shares all rate limits (registration/sign-in, failed sign-in per email+IP and per email, `/api/auth/me`, signed-in API, and health) across API instances and caches per-user task lists, Agenda, Calendar ranges, history, notifications, and notification settings for up to 10 seconds. Without Redis each limiter uses process memory and reads go to MongoDB.
- React 19 and Vite 8 for the browser client.
- Express 5 for the API.
- MongoDB Node.js driver 7 for persistence.

The project requires Node.js 22.12 or newer (`engines` in every `package.json`): `concurrently` 10 needs Node.js 22+, and on Node.js 22 Vite 8 needs 22.12+ (Vite accepts 20.19+ or 22.12+). MongoDB driver 7 alone needs 20.19+. A standalone local `mongod` is not sufficient for the app's transaction-based task and reminder operations.

## Features and behavior

### Accounts and sessions

- Account registration, sign-in, session lookup, and sign-out.
- Email addresses are trimmed and normalized to lowercase.
- New passwords must contain at least 10 characters and no more than 72 UTF-8 bytes, matching bcrypt's effective input limit; they are stored as bcrypt hashes. Sign-in also accepts legacy passwords up to 128 characters, although bcrypt only verifies their first 72 UTF-8 bytes.
- Authentication uses a signed JSON Web Token in an HTTP-only cookie. The cookie is `SameSite=Lax` and marked `Secure` in production. A session ends after seven days without use; using the app renews it at most once a day, but never past 30 days after the last password sign-in.
- Unsafe HTTP methods require a valid `Origin` header whose host (including port) matches the request host or the first `X-Forwarded-Host` supplied by a proxy trusted by Express, providing CSRF protection in addition to the cookie's `SameSite` setting. Reverse proxies must overwrite `X-Forwarded-Host` with the original host.
- Registration and sign-in are limited to 10 requests per minute per client IP as reported by Express, and failed sign-ins (only 401 wrong-credential responses count; successes, 503 outages, validation errors, and 429s do not) are additionally limited to 10 per 15 minutes per email and client IP (keyed on a hash of the email plus the IP, so a stranger's guesses cannot lock out the owner) and to a looser ceiling of 50 per hour per email, so spreading guesses over many IPs does not help. The ceiling does not apply to a browser that has already signed in to or registered that account: a successful sign-in or registration sets a signed, HTTP-only `task_keeper_device` cookie (path `/api/auth`, `SameSite=Strict`, 180 days, signed with a key derived from `JWT_SECRET`) holding hashes of up to five recent emails, so an attack on an email cannot lock its owner out of a known browser (a brand-new browser is still subject to the ceiling); both counters are Redis-backed when Redis is configured; `/api/auth/me` is limited to 120 per minute per IP. Session JWTs are signed and verified with HS256 only. Startup rejects a `JWT_SECRET` shorter than 32 characters, with fewer than 10 distinct characters, with a run of 8 or more sequential ascending or descending characters, made of a repeated block, containing a placeholder word (`secret`, `password`, `example`, `qwerty`, `change-me`, `0123456789`, the alphabet), or with less than 128 estimated bits of entropy. Responses carry a strict CSP, COOP/CORP, `Cache-Control: no-store` on `/api`, and HSTS (`max-age=15552000`; `includeSubDomains` only in production when Express sees the request as secure). In production, requests that Express does not recognize as secure (including `/api/health`) get HTTP 426 `HTTPS is required`; the reverse proxy must redirect HTTP to HTTPS, set trusted forwarded headers, and keep the app listener private. Push subscriptions are capped at 20 per account, require base64url keys, and reject endpoints with embedded credentials or fragments. At startup the server warns about a weak or placeholder `JWT_SECRET`, serving the build without `NODE_ENV=production` (skipped under `npm run dev`), and `TRUST_PROXY=true`. Signed-in API routes are limited to 600 requests per minute (`API_RATE_LIMIT`), applied after authentication and keyed per user; it does not cover `/api/auth/*` or `/api/health`, which has its own limit of 60 per minute per IP. Unknown `/api` paths require authentication, so they return 401 before 404. Logout bumps a per-user `tokenVersion` only if the presented token is still current (an old token cannot sign out the current session), which invalidates the account's sessions on every device; login always performs a password hash comparison so unknown emails take the same time. `npm run dev` trusts loopback proxies, and Vite replaces client-supplied forwarding headers with the connection details. An explicit `TRUST_PROXY` overrides this default: a digit string is a hop count, `true` trusts every forwarded header (and triggers a startup warning), and `false` or an empty value disables proxy trust. Otherwise, set `TRUST_PROXY` to trusted proxy addresses or CIDR ranges when running behind a proxy that overwrites forwarded headers; direct connections leave it unset. Loopback trust assumes local processes are trusted. `REDIS_URL` enables a shared Redis store across API instances for every limiter; if Redis is unavailable, the limiters fall back to process-local memory.
- Redis-backed API read caching is scoped by user ID, expires after 10 seconds, and is invalidated after task, Agenda, Calendar, history, notification, preference, and scheduler writes. If Redis is not configured or a cache read fails, requests read from MongoDB; if invalidation fails, the 10-second expiry bounds how long a cached response can remain stale. Caching is intended to reduce repeated database reads, not guarantee lower latency in every deployment.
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
- Server validation checks required schedule fields, title and notes length, due-time format, timezone identifiers (stored in canonical IANA form, so `america/new_york` becomes `America/New_York`), one-time calendar dates, and valid yearly calendar dates.
- Monthly dates unavailable in a particular month are clamped to that month's final day. For example, a task scheduled on the 31st occurs on February's final day. The app records the adjustment and creates a schedule-adjustment notification.
- February 29 is excluded from yearly schedules.
- Scheduled local dates and times use the schedule's IANA timezone. Recurrences keep the local due hour stable across daylight-saving transitions; if a scheduled local time falls in a clock gap, it shifts forward by the gap (for example, 02:30 becomes 03:30), including a skipped calendar date. A repeated local time uses its first occurrence.
- Users can create, edit, complete, snooze, archive, and restore tasks. An account can hold at most 500 tasks, active and archived combined; creating more returns 409. The active and archived task lists can be searched by task title or notes; while a search matches, the list shows how many tasks it is showing, and Escape clears the search. Switching between the active and archived lists also clears it.
- The Agenda view groups open occurrences due within the next seven days by the viewer's local date (labelling Today and Tomorrow), shows times in the viewer's timezone (with the task's own time added when its saved timezone differs), shows up to three lines of the task's notes, and includes still-actionable occurrences from their current local due day. Its Complete and Snooze actions follow the same rules as task cards. A separate, indented Calendar item appears directly below Agenda in the sidebar; it displays scheduled one-time and recurring task dates in a navigable month grid, with due times shown in the viewer's timezone, matching the day each item is placed on; the grid is dimmed and marked busy while a new month loads. Recurring projections begin when the current schedule took effect, so an edited schedule is not projected onto earlier dates; completed and missed occurrences recorded under an earlier schedule stay on their dates. The Today button opens the current day's task list, and selecting any date opens task cards with the same available actions, plus a New task action prefilled as a one-time task for that date. The selected section, calendar month/day, and archived-task view are restored after reloads in the same browser tab.
- Task dialogs keep keyboard focus inside, close with Escape, and restore focus to the opening control. Their fields and close controls are disabled while a save is in progress. After archive, restore, permanent delete, history-entry delete, or notification delete, focus moves to the next item (else the previous one, else the page heading). When an action fails while the page alert is scrolled out of view, the same message also appears in the toast. The startup **Retry connection** button appears only when the session check could not reach the server, not after a session expires. Switching pages moves focus to the page heading and sets the tab title to the page name (after any unread count). Time-based labels and buttons refresh every minute while the page is visible. If one of the initial data requests fails, the slices that loaded still render and only the failed one shows Retry; a successful action clears an earlier action error. New tasks cannot start before today, including from the Calendar day view, which hides New task on past days. History and notification row actions ignore repeat taps while their request runs. Complete, Snooze, and mark-read keep keyboard focus on the item (or its next control), and Clear history or Clear notifications moves focus to the page heading. A successful reload of the open view clears an earlier load-failure alert. The archived list refreshes with the poll while it is shown, and the Calendar day view says Loading instead of No tasks scheduled while its month loads. Toasts never block taps on the page or dialog beneath them. The task form closes as soon as a save succeeds; the list reload continues in the background. A load-failure alert is cleared only when the open view's data was actually applied, and a view whose reload failed keeps its Retry panel when the user navigates away and back. Signing in to a restored view loads its data once. If a reload after a successful mark-read or notification delete fails, the page warns that the change was saved but the latest data could not be loaded, instead of reporting a failed action. Leaving Tasks or the archived view cancels a slow archived-list open, so it cannot reopen the list later. Focus after a removal moves across grouped lists such as the Agenda's days. The Calendar day heading takes focus only when the user opens a day. When tasks have not loaded, the Calendar day view explains that task actions are unavailable (Loading, or a note with Retry) instead of hiding them silently.
- A one-time task whose due time is more than a minute in the past is rejected with 400 `Choose a time in the future.` on create, and on edit when the schedule changes; an edit that keeps a past schedule is allowed. Task cards name the task's timezone only when it differs from the viewer's.
- Editing a task clears snoozes, supersedes obsolete open occurrences, and replaces future occurrences for the old schedule while preserving completed history. An unchanged schedule preserves an actionable missed occurrence and does not recreate a completed slot, even if its history was deleted.
- Archiving hides a task from the active list (its archived card shows the saved schedule as paused, not a due date) without deleting its occurrences or history, prevents edits and completing or snoozing its occurrences, and cancels undelivered reminder deliveries for its open occurrences. Pending slots due while archived are skipped rather than recorded as missed; restoring resumes recurring schedules without backfilling the archived period, while a one-time slot skipped during archive stays skipped. Archived tasks can be permanently deleted, along with their occurrences, linked notifications, and delivery records; the delete runs in transactions of 1,000 occurrences, removing the task in the last one. The first batch marks the task `deletingAt`, and edit, archive, and restore return 409 while it is set; repeating the delete resumes it.
- Individual history entries and in-app notifications can be deleted from their respective views, and each view can be cleared in full. The Notifications view can show unread notifications only (marking one read then takes it off that list). A History entry snoozed more than twice shows the snooze count, which opens to every snooze time. Task notes keep their line breaks on task cards and in the Agenda; on task cards, notes over four lines (or about 320 characters) are clamped behind Show more. The task name and notes fields show a character count once within 20% of their limit. A reminder notification whose occurrence is still open and due today offers Complete (and, once due or missed, Snooze 30m) on the Notifications page. When a task action returns 404 or 409 (for example, Complete on an occurrence already completed on another device, which answers `This task was already completed or has moved on`), the client reloads the lists before showing the message. Switching between Sign in and Create account clears the password, hides it again, and removes earlier messages. Deleting a history entry never deletes an active task occurrence: a still-active missed occurrence is hidden from history, while completed and superseded occurrences are removed. Linked notifications and delivery records are deleted; clearing notifications removes all of the user's notifications and associated delivery records.

### Occurrences, missed work, and history

A task is the schedule; an occurrence is one scheduled instance. A one-time schedule creates one occurrence and is never advanced automatically; if the user changes its date or time after it closes, a new occurrence is created while prior occurrences remain in history. Recurring tasks continue to create occurrences according to their schedule. Occurrence documents keep snapshots of the task title, timezone, and due instant, plus lifecycle state, snooze state and event times, and reminder timestamps. History uses the timezone saved with each occurrence so editing a task's timezone does not change how earlier dates are displayed.

- New occurrences start as `pending`.
- When a due time passes without completion or an active snooze, the scheduler marks the occurrence `missed`, records `missedAt`, and creates a reminder. A pending occurrence already snoozed is skipped until the snooze expires.
- Open missed occurrences generate another reminder every 10 minutes from the last reminder. Snoozing pauses repeats until the snooze expires; the snooze-expiry reminder restarts the interval. The scheduler checks every 15 seconds, so reminders can arrive just after the 10-minute boundary. Completing the occurrence stops reminders. Only the first reminder inserts a notification: snooze-expiry reminders and repeats refresh the occurrence's existing reminder notification (new text and sequence, `createdAt` now, unread) and replace its finished deliveries. A partial unique index on `userId, sourceOccurrenceId` for `kind: 'reminder'` enforces this; it is skipped with a startup warning while older duplicate reminders still exist. The first reminder and snooze-expiry reminders send email and push; 10-minute repeats send push only, and they cancel or replace only the push delivery, so a pending first or snooze-expiry email still goes out. A reminder refreshed while its previous delivery is mid-send marks that delivery `resendRequested`; once the send finishes, the outbox queues it again as a fresh delivery.
- A missed occurrence remains in history and its notifications remain available, but it stops blocking the active task and repeat reminders when its own local due day ends. The scheduler recalculates the boundary from the task's current schedule and timezone, correcting missing or stale persisted expiries before superseding; this also protects restart recovery from outdated timestamps. Backlog recovery does not recreate later occurrences that were already generated or completed, including entries removed from history.
- Pending or missed occurrences can be completed on or after their due day in the occurrence's timezone, but not early. Completing a recurring occurrence advances the task to its next open occurrence; completing a one-time occurrence closes its schedule.
- A pending occurrence cannot be snoozed before it is due (409). Each snooze click adds 30 minutes to the later of the existing snooze deadline or the current time, capped at the end of the occurrence's scheduled local due day (its `missedExpiresAt`, or for a pending occurrence the value computed from its due time) and at 24 hours ahead; the last 50 snooze times are kept. Snoozing an occurrence already snoozed to the end of its due day returns 409 and records nothing. The task card shows the updated deadline, and the scheduler creates a follow-up reminder when it arrives.
- History shows each recorded snooze time and the completion time for completed occurrences. Snooze times are recorded from the change that introduced this field onward; older occurrences have no snooze event times to display.
- Editing a task clears snoozes and retains an actionable missed occurrence when the schedule is unchanged. Otherwise, already-due open occurrences are superseded, with missed occurrences retained in history. Future occurrences for the old schedule are removed and replaced with the edited schedule.
- The history view lists completed and missed occurrences newest first, can show only completed or only missed entries (Clear history always clears both), and uses a stable `(dueAt, _id)` cursor for pagination. The API continues to accept offset pagination for compatibility, but rejects offsets above 10000 (400 `History offset is too large`); the client uses cursors. Deleting an active missed entry hides it from history without changing the occurrence that keeps its task actionable.
- Completing, snoozing, editing, archiving, or restoring a task makes its affected active occurrence visible in history again if that entry was previously hidden by a history deletion. History remains an occurrence record, not a log of every task-field change.
- Archived tasks remain in the database, so their history remains accessible.

### Notifications

The application supports three notification channels:

1. **In-app and foreground browser alerts:** Durable notification documents are stored in MongoDB and displayed in the paginated Notifications view. Reminder text names the time the task was due, in the task's timezone. While signed in, the browser checks for new notifications every 15 seconds and refreshes only the open view (My tasks, the first History page, Agenda, or Calendar), including when in-app reminders are disabled; a view also reloads when it is opened. The browser tab title shows the total unread notification count. After the user grants browser notification permission, due-task reminders appear as native browser alerts while task_keeper is open. A repeat reminder replaces the earlier alert and pops up again. If alerts have not been enabled, a toast appears while the app tab is visible; it stays 3.2 to 10 seconds depending on the message length. Foreground alerts use the service worker and require In-app reminders to be enabled; they do not require VAPID configuration. Foreground and background alerts use the same notification tag so overlapping delivery replaces the existing alert instead of showing a duplicate.
2. **Email:** Optional delivery through SMTP using Nodemailer.
3. **Background browser push:** Optional Web Push delivery using VAPID, the browser Push API, and a service worker. The Reminders panel (at the top of the Notifications page) manages the account preference and current browser subscription. Signing out removes that browser's subscription from the account and unsubscribes it locally. This can deliver while the app tab is closed.

Email is an optional server-side integration. When it is configured, the Reminders panel (top of the Notifications page) shows an Email switch. New accounts start with email reminders off (`newUserNotificationPreferences` in `auth.js`); users without a stored email preference are treated as email off (defaults come from `defaultNotificationPreferences` in `reminderRules.js`). Each user may be sent at most `EMAIL_DAILY_LIMIT` emails (default 50) in any rolling 24 hours, counted from the `emailSendLog` collection: the count and the new row are written in one transaction that first touches the user's `emailSendCheckedAt`, so concurrent API instances cannot both pass the cap; a row is written when a send starts (possibly-sent emails count; ones proven never handed to SMTP are removed) and expires after 25 hours, and no user action deletes it; over the cap the delivery is cancelled with `Daily email limit reached`. Each reminder email ends with a short footer that links to `APP_URL` (when set) and explains how to turn reminder emails off. When a snooze-expiry reminder is created for a missed occurrence, earlier still-unsent email and push deliveries for that occurrence are cancelled; a 10-minute repeat replaces only push, preserving any pending email. Delivery records are created only for channels whose transport is configured, and `pending` or `waiting_for_configuration` records expire 30 days after their last update. Background push is available in the Reminders panel (at the top of the Notifications page) when VAPID keys are configured: users can toggle the account preference and register or remove the current browser. Missing server configuration leaves delivery waiting until it is available; retryable failures use backoff (details below). In-app reminders remain available either way. When In-app reminders are turned off, new reminder and schedule-adjustment notifications are stored as already read, `GET /api/notifications` returns an empty list with `unread_count` 0, and turning the preference off marks existing unread notifications as read. Foreground browser alerts require notification permission, a service worker, and In-app reminders enabled. Background browser push requires HTTPS (localhost is allowed), browser notification permission, a service worker, a registered subscription, and configured VAPID keys. Push endpoints are validated against supported secure browser notification services, and an endpoint already registered to another account is reassigned to the account that registers it (the browser holds the subscription), so the previous account stops receiving pushes there.

Foreground polling uses transactionally assigned per-user sequence numbers to fetch new unread notifications without rescanning old unread pages. Deploy all API instances together when upgrading to this sequence-based feed.

External notification deliveries use separate MongoDB documents with `pending`, `waiting_for_configuration`, `sending`, `sent`, `failed`, or `cancelled` state, retry time, attempt count, and last error. Retryable failures use exponential backoff: the delay doubles from 1 minute up to a 60-minute cap, and a delivery stops after 5 attempts. Missing email or push configuration, or a user with no registered browser, waits 5 minutes between checks without consuming an attempt; a configuration-waiting delivery becomes eligible again once that channel is configured. SMTP failures are classified by the command that failed (`classifyEmailSendError` in `delivery.js`): errors before the message body (connection setup and its connect, greeting, or TLS-upgrade timeouts, DNS failures, refused connections, EHLO/STARTTLS/AUTH, and temporary MAIL FROM or RCPT TO refusals) are retried; a permanent 5xx refusal of MAIL FROM or RCPT TO cancels the delivery without retrying; neither counts toward the daily limit. Errors during or after DATA, or at an unknown point, are uncertain and the delivery is cancelled to avoid a duplicate email. SMTP connections use a 20-second connection and greeting timeout and a 30-second socket timeout, inside a 55-second limit per send. An email send interrupted mid-send (stale claim after the send started) is never re-emailed: the possibly-sent marker survives reclaims and retries, and if the `sent` status cannot be saved after a successful send the record stays `sending` and is cancelled when reclaimed instead of being sent again. Stale `sending` records are reclaimed after five minutes while attempts remain; a stale record already at the attempt limit is marked failed without another send. Deliveries are cancelled if their reminder occurrence is no longer actionable or its task is archived, or if the user has disabled that channel, provided cancellation wins before the worker marks the send as started. An external provider call already started cannot be recalled and may finish after a task edit or archive. Push deliveries attempt other browsers even if one fails and record each successfully served subscription so a later retry skips it. Subscriptions that return HTTP 404 or 410 are deleted. If every attempted subscription is gone and none ever succeeded, the delivery is neither marked sent nor failed: like a user with no browser, it waits and retries every 5 minutes without using an attempt until a browser is registered or the reminder stops being actionable. A process crash between push-provider acceptance and recording success can still result in a duplicate push.

## Architecture and repository layout

The root package uses npm workspaces to coordinate the client and server:

```text
.
├── client/
│   ├── public/
│   │   ├── apple-touch-icon.png
│   │   ├── brand-icons/  (metal.png, clay.png, glass.png, gold-rim.png)
│   │   ├── favicon.ico, favicon-16x16.png, favicon-32x32.png
│   │   ├── icon.svg
│   │   ├── sw.js
│   │   └── theme-init.js
│   ├── test/
│   │   ├── api.test.js
│   │   ├── brandIcon.test.js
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
│   │   ├── brandIcon.js
│   │   ├── calendarDates.js
│   │   ├── components/   (AgendaView, AuthScreen, BrandMark, CalendarView, NotificationSettings, TaskCard, TaskForm, ThemeFooter)
│   │   ├── hooks/        (useAgenda, useAuthSession, useCalendar, useHistory, useNotificationSettings, useNotifications, useTasks)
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
│   ├── package.json
│   └── vite.config.js
├── server/
│   ├── src/
│   │   ├── app.js
│   │   ├── auth.js
│   │   ├── config.js
│   │   ├── db.js
│   │   ├── delivery.js
│   │   ├── deliveryRetry.js
│   │   ├── errors.js
│   │   ├── history.js
│   │   ├── index.js
│   │   ├── notificationDeliveries.js
│   │   ├── notifications.js
│   │   ├── occurrences.js
│   │   ├── pushDelivery.js
│   │   ├── redis.js
│   │   ├── recurrence.js
│   │   ├── reminderRules.js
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
│   │   ├── emailAbuse.test.js
│   │   ├── errors.test.js
│   │   ├── https.test.js
│   │   ├── notifications.test.js
│   │   ├── occurrences.test.js
│   │   ├── pushDelivery.test.js
│   │   ├── recurrence.test.js
│   │   ├── redisInvalidate.test.js
│   │   ├── reminderPileup.test.js
│   │   ├── requestSecurity.test.js
│   │   ├── scheduler.test.js
│   │   ├── schedulerResilience.test.js
│   │   ├── shutdown.test.js
│   │   ├── tasks.test.js
│   │   └── validation.test.js
│   └── package.json
├── scripts/
│   └── generate-architecture-pdf.mjs
├── assets/icons/     (design sources: Blender scripts, renders, favicon sets; not bundled)
├── .github/
│   ├── workflows/ci.yml
│   ├── dependabot.yml
│   └── skills/       (agent workflow skills)
├── build/            (git-ignored client build output served by Express)
├── .env.example      (documented template for the private .env)
├── .gitignore
├── .nvmrc
├── AGENTS.md
├── compose.redis.yml
├── package.json
├── package-lock.json
├── README.md
├── overview.md
├── switch-to-windows.cmd
└── task_keeper_architecture_dependencies.pdf
```

`AGENTS.md` is the quick-start for AI coding agents (commands, conventions, pitfalls). `overview.md` is the full reference. `task_keeper_architecture_dependencies.pdf` is generated by `npm run docs:pdf` (`scripts/generate-architecture-pdf.mjs`). `switch-to-windows.cmd` removes WSL workspace links and reinstalls dependencies with `npm ci` so a WSL checkout can be used from Windows.

### Client

- `client/src/App.jsx` is the app shell: it owns the active page, view-preference saving, theme, and the task action handlers (complete, snooze, archive, restore, delete, save), and composes the components and hooks below.
- `client/src/components/` holds the views: `AuthScreen`, `TaskForm` (new/edit dialog, timezone-aware, with an inert background while open), `TaskCard`, `AgendaView` (seven-day Agenda), `CalendarView` (monthly Calendar and the day view), `NotificationSettings` (reminder settings, foreground alerts, background push controls), and `ThemeFooter`.
- `client/src/hooks/` holds state extracted from the shell: `useAuthSession` (sign-in/out, expiry, startup retry), `useNotifications` (the 15-second poll, toasts, foreground alerts) with `useNotificationSettings` (preferences and browser/background push setup), `useTasks`, `useAgenda`, `useCalendar`, and `useHistory`. Each data hook guards against stale responses with a generation counter, and the poll uses a ref plus a stable interval.
- `client/src/lib/format.js` and `client/src/calendarDates.js` contain shared date/format and Calendar grid helpers.
- `client/public/theme-init.js` sets the theme before first paint without an inline script, and `client/public/sw.js` handles push and only opens same-origin relative notification URLs. It activates a new version immediately, shows a generic `task_keeper reminder` for a push without a usable title, and on click prefers a focused or visible app window, asking the page to open the link (a same-origin `postMessage`) when the window cannot be navigated directly.
- `client/src/feeds.js` loads cursor-paginated history and notification pages, including unread notifications used by foreground alerts.
- `client/src/api.js` is the same-origin JSON API helper; it includes session cookies and normalizes network and server errors for the UI.
- `client/src/viewPreferences.js` validates and stores the active section, Calendar month/selected date, and archived-list mode in `sessionStorage` so they can be restored after a reload in the same tab.
- `client/src/main.jsx` mounts React.
- `client/src/components/BrandMark.jsx` renders the app logo from `client/public/brand-icons/`. Clicking the sidebar logo cycles through the four Blender styles (metal, clay, glass, gold rim); the sidebar name still links to My tasks.
- `client/src/brandIcon.js` lists the logo styles and reads and saves the chosen one in `localStorage` (default metal), which the sidebar, sign-in card, and loading screen all use.
- `client/src/userPreferences.js` saves and reads (in `localStorage`) whether the signed-in email address is shown.
- `client/src/theme.js` reads, saves, and applies the theme preference (`data-theme` and theme-color metadata).
- `client/src/sessionGuard.js` builds the `isCurrentSession` check that lets hooks ignore responses from a previous user or session.
- `client/src/notificationSettings.js` holds the predicates that decide when the browser-alert setup and background-push controls are shown.
- `client/src/push.js` converts the server's base64url VAPID key for the browser Push API; `client/test/` covers the conversion.
- `client/src/styles.css` contains the responsive application styling and light/dark color palettes.
- Dark mode is the default when no browser theme preference is saved. The theme toggle appears at the bottom of the sign-in/sign-up screen and each signed-in page; the selection is saved in browser local storage (`theme`), applied as `data-theme` on `<html>`, and reflected in the browser's theme-color metadata.
  - The control is an accessible checkbox with `role="switch"` and the label "Dark mode", inside `<footer class="theme-footer">`.
  - The footer is in normal document flow on every viewport (it sits after the page content). It must not be `position: fixed` or sticky: that previously covered content or hid the switch on mobile.

#### Design system (`styles.css`)

- Colors are CSS custom properties on `:root`, with dark overrides under `:root[data-theme='dark']`. Base tokens: `--green`, `--ink`, `--muted`, `--line`, `--paper`, `--canvas`, `--surface`.
- Accent tokens: `--accent-teal`, `--accent-blue`, `--accent-violet`, `--accent-amber`, `--accent-coral` plus `--accent-blue-soft`, `--accent-violet-soft`, and `--accent-amber-soft` backgrounds (teal and coral have no soft variant). Task cards cycle teal/blue/violet/amber through `--task-accent`; missed tasks use coral. History and Notifications nav tabs use blue and violet.
- Prefer these tokens (with `color-mix`) over hard-coded hex values so both themes stay consistent.
- Dark mode uses a near-black canvas and gray (not white) text, while keeping colored accents.
- The mobile layout is a single column at `max-width: 740px` with a compact header (brand and sign-out on one row, nav on the next). Avoid shrinking it into a narrow "box".
- `client/public/sw.js` handles push events and notification clicks.
- `client/index.html` is the Vite HTML entry point.

### Server

- `server/src/index.js` checks runtime configuration, logs startup security warnings, opens the HTTP listener, then connects to Redis and retries the MongoDB connection until available, and starts the scheduler after MongoDB connects. On `SIGINT`/`SIGTERM` it stops the scheduler, closes the HTTP server and idle keep-alive connections, then runs cleanup steps in order: scheduler, Redis, Redis connection, MongoDB. Each step is bounded to 30 seconds except the scheduler step (65 seconds; `stopScheduler` waits up to 60 seconds for active ticks). A hard-exit timer fires after about 195 seconds, and a second signal exits immediately.
- `server/src/app.js` configures Express: proxy trust, security headers and CSP, the production HTTPS check (HTTP 426), a 32 KB JSON body limit, cookies, the `Origin` check for unsafe methods, the per-user API limiter and the health limiter, `/api/health`, the API routers, and static serving of the `build/` folder (with SPA fallback for non-API paths) when it exists. Content-hashed files under `build/assets/` are cached for a year (`immutable`); `index.html`, `sw.js`, and other unhashed files are sent with `Cache-Control: no-cache` so a new release reaches browsers on their next load.
- `server/src/auth.js` implements registration/login/logout/session lookup, password hashing, signed cookies, authentication middleware, and rate limiting.
- `server/src/db.js` owns the MongoDB client lifecycle, selected database, and startup index creation.
- `server/src/redis.js` owns the optional Redis client lifecycle, the shared rate-limit store used by all limiters, and the short-lived per-user read cache. Limiters fall back to process-local memory; cache failures bypass Redis and use MongoDB.
- `server/src/notificationDeliveries.js` holds the shared delivery-cancellation helpers (used by the scheduler and task routes); `tasks.js` re-exports `cancelOccurrenceNotificationDeliveries`.
- `server/src/tasks.js` implements task/occurrence APIs, including the user-scoped Calendar range endpoint, response mapping, ownership checks, and lifecycle updates.
- `server/src/history.js` implements the History list (offset or cursor pages), clear-all, and single-entry delete routes; it is mounted on `/api/tasks` ahead of the task router so `/history` is never read as a task id.
- `server/src/requestSecurity.js` validates the `Origin` of unsafe requests against the request host or a trusted `X-Forwarded-Host`.
- `server/src/occurrences.js` inserts occurrences idempotently (upsert keyed by task and due instant) and creates schedule-adjustment notifications.
- `server/src/recurrence.js` calculates timezone-aware first and subsequent occurrences and projects schedules into date ranges.
- `server/src/scheduler.js` fills the occurrence schedule, creates initial, snooze-expiry, and 10-minute repeat reminders for open missed occurrences, revalidates missed-expiry timestamps, and runs the delivery loop.
- `server/src/delivery.js` claims, sends, retries, and records email and push delivery documents, re-checking each reminder just before sending.
- `server/src/reminderRules.js` holds the reminder-eligibility and notification-preference defaults shared by the scheduler and delivery outbox.
- `server/src/deliveryRetry.js` calculates notification delivery retry states and delays; `server/src/pushDelivery.js` tracks successful push subscriptions across retries.
- `server/src/shutdown.js` runs ordered shutdown cleanup steps without skipping later resources after a failure.
- `server/test/` contains the server regression suite; `client/test/` contains client utility tests. Both use the Node.js built-in test runner through `npm test`; both run serially (`--test-concurrency=1`) to limit resource use.
- `server/src/notifications.js` implements notification queries, read state, preferences, and push subscriptions.
- `server/src/validation.js` validates task input and calendar constraints.
- `server/src/config.js` loads `.env` and validates required/optional runtime configuration.
- `server/src/errors.js` formats validation, HTTP, and unexpected errors as JSON responses.

## MongoDB data model

The server uses the official MongoDB Node.js driver directly. Documents use UUID strings as `_id` values and camelCase fields internally. API response mapping preserves the existing frontend's snake_case field names where expected. Multi-document task, history, and reminder changes use MongoDB transactions to keep related records consistent. The application creates indexes at startup; there is no SQL migration to run.

### Collections

| Collection | Purpose |
| --- | --- |
| `users` | Email, password hash, user ID, creation time, embedded notification preferences, `tokenVersion` (session revocation), `notificationSequence` (per-user notification counter), `taskQuotaCheckedAt` (serializes concurrent task creation for the 500-task cap), and `emailSendCheckedAt` (serializes the daily email limit check across instances) |
| `tasks` | User-owned schedule definitions (including a one-time local due date and completion timestamp when applicable), timezone, next due instant, archive state and `archivedAt`, and `scheduleChangedAt` (when the current schedule took effect) |
| `occurrences` | Scheduled task instances: task-title snapshot, status, due time, `activeSlot` (`active` while open; a unique value once superseded), `dateAdjusted`, `initialNotifiedAt`, `lastReminderAt`, completion/missed/`supersededAt`/`missedExpiresAt`/`historyDeletedAt` timestamps, and snooze state with `snoozeHistory` (capped at 50 entries) |
| `notifications` | In-app notifications with `kind`, read state, and a per-user `sequence`; linked to an occurrence through `sourceOccurrenceId` (reminders) or `occurrenceId` (schedule adjustments); expire 90 days after `createdAt` (TTL) |
| `pushSubscriptions` | Browser subscriptions keyed by endpoint and owner |
| `notificationDeliveries` | Retryable per-channel outbox records: `channel` (`email` or `system` for push), `status`, `attempts`, `retryAfter`, `lastError`, `claimId`, `sendStartedAt`, and `deliveredSubscriptionIds`; terminal records (sent, cancelled, or failed after the maximum attempts) expire 30 days after `updatedAt` (TTL) |
| `emailSendLog` | One row per email send attempt (`userId`, `deliveryId`, `sentAt`) used to enforce `EMAIL_DAILY_LIMIT`; expires after 25 hours |
| `schedulerLocks` | Single `reminder-scheduler` document (`owner`, `leaseUntil`, `lastTickAt`) used to coordinate a scheduler tick across API instances and to report scheduler health |

### Indexes

`connectToDatabase()` first drops any legacy unique occurrence index on `taskId` and `dueAt` that lacks `activeSlot`, then creates:

- `users`: unique `email`.
- `tasks`: `userId, archived, nextDueAt`; and `archived, nextDueAt` (global scheduler lookup).
- `occurrences`: unique `taskId, dueAt, activeSlot`, restricted to `pending` and `missed` documents, so at most one open occurrence exists per task and due instant while completed or superseded history may coexist with a newly scheduled occurrence; `taskId, status, dueAt`; `userId, dueAt (desc), _id (desc)`; `status, dueAt, initialNotifiedAt`; `status, missedExpiresAt`; `status, snoozedUntil`; and `status, lastReminderAt`.
- `notifications`: `userId, createdAt (desc)`; `userId, createdAt (desc), _id (desc)`; `userId, readAt, createdAt (desc), _id (desc)`; unique `userId, sequence` where `sequence` is a number (partial); and unique `occurrenceId, kind` where `occurrenceId` is a string (partial; schedule-adjustment notifications). Task reminders use `sourceOccurrenceId` and are coordinated by the scheduler lease instead. Also `userId, sourceOccurrenceId`, and a 90-day TTL index on `createdAt`.
- `pushSubscriptions`: unique `endpoint`; and `userId`.
- `emailSendLog`: `userId, sentAt`; TTL on `sentAt` (25 hours).
- `notificationDeliveries`: partial `resendRequested` (rows waiting to be resent); unique `notificationId, channel`; `status, retryAfter, updatedAt` (queue lookup); `userId, notificationId`; `userId, channel, status, updatedAt (desc)` (daily email cap); and three partial TTL indexes on `updatedAt` (30 days) matching only `sent`, `cancelled`, and `failed` with attempts at the maximum, so pending, waiting, sending, and retrying deliveries never expire.

MongoDB does not use relational foreign keys. The API scopes documents by `userId`, and the scheduler uses explicit lookups between user, task, occurrence, notification, and delivery documents. Task archival is logical: it does not delete related documents.

## API overview

All endpoints use the `/api` prefix and return JSON except where noted. In development, Vite proxies API requests to Express. Authenticated routes use the `task_keeper_session` cookie.

### Health and authentication

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Pings MongoDB; returns 503 `{"status":"degraded"}` when the ping fails or no scheduler tick has finished in the last 2 minutes (the tick check is not judged during the first 2 minutes after the scheduler starts). While MongoDB is unreachable, failing over, or shutting down, other API routes return 503 with `Retry-After: 5` |
| `POST` | `/api/auth/register` | Creates an account and session |
| `POST` | `/api/auth/login` | Authenticates and starts a session |
| `POST` | `/api/auth/logout` | Clears the session cookie and revokes the account's sessions on all devices (increments `tokenVersion`); returns 204 |
| `GET` | `/api/auth/me` | Returns the signed-in user |

### Tasks and occurrences

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/tasks` | Lists active tasks |
| `GET` | `/api/tasks?archived=true` | Lists archived tasks |
| `GET` | `/api/tasks/agenda` | Lists active open occurrences due within the next seven days or still actionable on their local due day |
| `GET` | `/api/tasks/calendar?start_at=...&end_at=...` | Projects active task schedules into a validated calendar range of up to 43 days; plus results recorded under earlier schedules; each entry's `status` is `completed`, `missed`, or `null` (open or upcoming) |
| `POST` | `/api/tasks` | Creates a one-time or recurring task |
| `PATCH` | `/api/tasks/:id` | Updates a task and its open future schedule |
| `DELETE` | `/api/tasks/:id` | Archives a task without deleting history |
| `DELETE` | `/api/tasks/:id/permanent` | Permanently deletes an archived task and its related records |
| `POST` | `/api/tasks/:id/restore` | Restores an archived task |
| `GET` | `/api/tasks/history?limit=100&status=...&before_due_at=...&before_id=...` | Lists occurrence history using a stable cursor; limit is 1–200. Optional `status` is `completed` or `missed`. Offset pagination remains supported for compatibility. |
| `DELETE` | `/api/tasks/history` | Clears visible history: deletes completed and superseded missed occurrences, hides still-actionable missed occurrences, and removes linked notifications and delivery records, in transactions of 1,000 occurrences |
| `DELETE` | `/api/tasks/history/:id` | Deletes a history occurrence or hides an active missed occurrence, and removes linked notifications |
| `POST` | `/api/tasks/occurrences/:id/complete` | Completes an open occurrence |
| `POST` | `/api/tasks/occurrences/:id/snooze` | Snoozes an open occurrence for 30 minutes, capped at its due day's end and 24 hours ahead |

### Notifications and preferences

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/notifications?limit=100&before_created_at=...&before_id=...&unread_only=true` | Lists in-app notifications with an optional stable cursor and unread filter; limit is 1–200. Returns `next_cursor`, total `unread_count`, and the current `notification_sequence`. For incremental polling, `after_sequence` replaces the before cursor and returns newer notifications in sequence order with `next_sequence`; incremental pages return `null` for `unread_count`. |
| `DELETE` | `/api/notifications` | Clears all in-app notifications and their associated delivery records, 1,000 notifications per transaction |
| `PATCH` | `/api/notifications/read` | Marks all of the user's notifications created up to `through` (ISO date-time) as read; returns 204 |
| `PATCH` | `/api/notifications/:id/read` | Marks a notification as read |
| `DELETE` | `/api/notifications/:id` | Deletes a notification and its associated delivery records |
| `GET` | `/api/settings/notifications` | Reads preferences and channel availability |
| `PUT` | `/api/settings/notifications` | Updates notification preferences |
| `POST` | `/api/push-subscriptions` | Registers or updates a browser subscription; returns 201, 503 when VAPID keys are not configured, and 409 beyond 20 browsers; an endpoint registered to another account is reassigned to the caller. The endpoint must be `https` on an allowlisted push service, with no credentials or fragment |
| `DELETE` | `/api/push-subscriptions` | Removes the signed-in user's browser subscription; the JSON body must contain `{ "endpoint": ... }`; returns 204 |

## Background scheduler

The API process runs the reminder scheduler and the delivery worker; neither needs a separate process. They are two independent 15-second intervals in the same process, each also run once at startup. A MongoDB lease in the single `reminder-scheduler` document of `schedulerLocks` prevents concurrent scheduler ticks across API instances; the lease lasts 2 minutes, is renewed every 40 seconds while a tick runs, and is released when the tick finishes; a successful tick also records `lastTickAt`, which `/api/health` uses. A tick stops if it loses its lease. A failing task or occurrence is logged and skipped for about five minutes instead of blocking other records. Email and push sends time out after 30 seconds. A delivery whose recipient no longer exists is cancelled. On shutdown the scheduler stops ticking and waits up to 60 seconds for active ticks (see `server/src/index.js` above).

Each scheduler tick (`runSchedulerTick`) processes records in batches of 100 and runs these phases in order:

1. `createUpcomingOccurrences` creates and extends occurrences for recurring tasks through the rolling seven-day horizon, even when an earlier future occurrence is already open. Slots whose missed window has already ended are skipped without creating occurrences. One-time tasks are skipped here: their single occurrence is created when the task is saved, and they are never advanced. Caches of changed users are then invalidated.
2. `expireMissedOccurrences` supersedes a missed occurrence when its own local due day ends and ensures that the next scheduled occurrence exists for recurring tasks; a one-time task is closed instead of advanced. The missed history entry and its notifications remain, but the old occurrence no longer blocks the current task or receives repeat reminders. Before superseding, it reconciles missing or stale expiry timestamps against the task's current schedule and timezone. The comparison happens outside a transaction; a stale timestamp is fixed with one conditional update, and a transaction opens only when an occurrence actually expires. Caches are invalidated again.
3. `createDueReminders` marks due, unnotified pending occurrences as missed and creates the initial reminder plus delivery records for enabled external channels; creates a reminder when a snooze expires; and creates another reminder every 10 minutes for occurrences that remain missed and open. Snoozing pauses that interval and expiry restarts it.

After the phases, the tick invalidates the caches of any remaining changed users and releases the lease.

The delivery worker is claim-based: each pass atomically claims up to 50 eligible email/push records, dispatches them for up to 5 users at a time (each user's own deliveries in order, so the daily email cap cannot race), and records success or retry state. A failed delivery is logged without stopping that user's other deliveries, and a pass always waits for all its workers before the next one can start. Active claims are renewed while delivery is in progress and an individual claim ID prevents an old worker from updating a reclaimed delivery. Delivery claims are coordinated separately from the scheduler lease, so a slow provider does not block scheduling. Retry, backoff, and cancellation rules are described under [Notifications](#notifications).

The API process must remain running for scheduler reminders to be processed. When the app is open and signed in, the browser checks for in-app reminders every 15 seconds (each poll refreshes only the open view, History only its first page; hidden tabs check notifications only; tasks, history, and views reload when opened, when the tab becomes visible, or when the network returns, and an offline note shows while offline). Email and push delivery requires the corresponding server configuration and enabled user preference. Unique task/occurrence and notification/delivery indexes protect their respective records; reminder creation is coordinated by the scheduler lease. Local deployments need replica-set mode for transactions; MongoDB Atlas clusters provide replica-set transaction support.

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
| `server` | `express-rate-limit` | 8.7.6 | Rate limits for authentication, signed-in API, and health requests |
| `server` | `redis` | 6.4.0 | Optional Redis client for shared rate limits and short-lived API read caching |
| `server` | `rate-limit-redis` | 6.0.2 | Redis store for the rate limiters |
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
| `JWT_SECRET` | High-entropy session-signing secret of at least 32 characters and 128 estimated bits; weak patterns and placeholders are rejected (see Accounts and sessions) |

### General settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `MONGODB_DATABASE` | URI database name, otherwise `task_keeper` | Literal database name to select; do not URI-encode it |
| `DB_POOL_MAX` | `10` | MongoDB maximum connection pool size |
| `DB_SERVER_SELECTION_TIMEOUT_MS` | `10000` | MongoDB server-selection timeout |
| `PORT` | `3001` | API port |
| `HOST` | all interfaces | Optional bind host for the API and Vite development server; set to `127.0.0.1` to restrict local development to this machine |
| `TRUST_PROXY` | `loopback` for `npm run dev`, otherwise unset | Trusted proxy IPs or CIDR ranges, `loopback`, or a hop count such as `1` (digit strings are hop counts) for Express client IP detection; `true` trusts all forwarded headers and is warned about; an empty value or `false` disables trust |
| `API_RATE_LIMIT` | `600` | Maximum signed-in API requests per user per minute, applied after authentication; does not cover `/api/auth/*`. `/api/health` is limited separately to 60 per minute per IP |
| `NODE_ENV` | unset | `production` enables secure-only session cookies and rejects requests Express does not recognize as HTTPS with HTTP 426 |
| `ENV_FILE` | project `.env` | Optional environment file location |
| `REGISTRATION_ENABLED` | `true` | `false` (any case) closes sign-ups: `POST /api/auth/register` returns 403 `New sign-ups are closed.` |
| `EMAIL_DAILY_LIMIT` | `50` | Maximum emails per user per rolling 24 hours (positive integer; invalid values use 50); over the cap the delivery is cancelled |
| `APP_URL` | unset | Public web address (http or https) linked from reminder email footers; other values are ignored |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL for shared rate limits and short-lived API read caching; leave it empty to disable Redis, or use process-local limits and uncached MongoDB reads when Redis is unavailable |

### Optional email settings

`EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_SECURE`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, and `EMAIL_FROM` configure SMTP. Email is considered configured when host, a valid port, and sender are supplied; SMTP username and password must be set together or both omitted. When `EMAIL_SMTP_SECURE` is `true`, SMTP uses implicit TLS (typically port 465); otherwise it requires STARTTLS and fails if encryption is unavailable.

### Optional browser push settings

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` configure Web Push. Push needs both the public and private key; `VAPID_SUBJECT` defaults to `mailto:admin@example.com`. The private key must remain secret. Generate a key pair with `npx web-push generate-vapid-keys`.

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

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request with read-only `contents` permission: `npm ci`, `npm test`, then `npm run build`, using the Node.js version in `.nvmrc`. Dependabot (`.github/dependabot.yml`) opens weekly update pull requests for npm and GitHub Actions. The default branch is `master`; develop on a feature branch and merge through a pull request.

## Scripts

Run from the repository root:

| Command | Effect |
| --- | --- |
| `npm run dev` | Starts the API in Node watch mode and the Vite development server |
| `npm run build` | Builds the React client into the repository-root `build/` folder |
| `npm test` | Runs all server tests serially to limit resource use, then the client regression suite |
| `npm run docs:pdf` | Regenerates the architecture and dependencies PDF from the current project manifests |
| `npm start` | Starts the API, MongoDB client, and reminder scheduler |

Run `npm test` for the server and client regression suites and `npm run build` for client build validation. Server and client tests intentionally use `--test-concurrency=1` to avoid high resource spikes; keep the tests serial when changing the test scripts. Use the browser-control skill for safe, user-visible workflow checks. Verify API behavior with the running app when the change affects server routes or scheduling.

On Windows, if PowerShell blocks the `npm.ps1` shim, run commands as `npm.cmd run dev`, `npm.cmd run build`, and similar.

## Known gotchas

- `.env` contains private configuration and is git-ignored. Never print, commit, or copy it.
- Date/time bugs are the most likely regressions. Test editing a task after it was snoozed or missed (snooze must clear, stale occurrences must be superseded).
- Users should never see raw server errors. The client shows short friendly messages (`pageError` banner); see `errors.js` for the server side.
- The workspace was not under Git until late in development. If an editor shows "changes … were … Keep/Undo" errors, the editor's change tracking is stale; the file on disk is authoritative.

## Product scope

The current product is a personal task manager. Each account has private tasks; shared tasks, teams, and collaboration are not currently implemented.
