---
name: task-keeper-control
description: 'Use the task_keeper browser UI to test or manage accounts, tasks, Calendar month/day views, snoozes, history, notifications, archive/restore, login/logout, and themes. Use for frontend smoke tests or end-to-end task_keeper operations.'
argument-hint: 'Describe the task_keeper account, workflow, or UI checks'
user-invocable: true
---

# task_keeper Frontend Control

Use the browser UI for requested task_keeper operations and frontend testing. Do not replace user-visible flows with direct API calls or database edits.

## First-run setup and capability check

1. Locate the task_keeper repository root; confirm it contains `package.json`. Read its `README.md` and `AGENTS.md` for current setup and safety notes. Do not assume the current working directory is the repository.
2. Confirm browser-control tools are available and identify the user-provided origin or shared task_keeper tab. For local development, the usual frontend is `http://localhost:5173`, with API health at `http://localhost:3001/api/health`. If browser tools are unavailable, explain that UI testing cannot be performed; do not claim a browser test.
3. If the local app is needed, check whether it is already running before starting it. From the repository root, start Redis first with `docker compose -f compose.redis.yml up -d`, verify `docker compose -f compose.redis.yml exec -T redis redis-cli ping` returns `PONG`, then start the app with `npm.cmd run dev` in Windows PowerShell or `npm run dev` in other shells. Always run the Compose command before the dev command, even though Redis has runtime fallbacks. If Redis does not become ready, do not proceed as if startup succeeded; report the blocker. Keep a process you start alive while using the app; do not stop an existing process you did not start.
4. Wait for startup and verify `http://localhost:3001/api/health` returns `{"status":"ok"}` before attempting sign-in or registration. The API can begin listening before MongoDB is connected, so an early health request may fail; retry until it succeeds. A loaded frontend or Vite HTTP 200 alone does not establish API/database readiness.
5. If dependencies are missing, use the repository's lockfile and package-manager instructions to install them. If required configuration or database access is missing, report the blocker. Never read, print, or request secrets from `.env`; do not invent configuration values or credentials.
6. Open or reuse the browser page, confirm the page title and origin, and read the current UI before acting. Determine whether someone is already signed in and inspect which view is open. Do not sign out an existing user unless requested.

Development Vite and API servers bind to all interfaces by default. Only start or use them on a trusted network; do not treat localhost development mode as a secure deployment.

## UI map (use these exact labels)

- **Auth page**: fields **Email** and **Password** (10–128 characters; new passwords are also limited to 72 UTF-8 bytes); submit button is **Sign in** or **Create account**; the mode link at the bottom is **Create an account** / **Sign in**. Errors appear in a `role="alert"` paragraph. The **Dark mode** switch sits at the bottom.
- **Signed-in shell**: sidebar buttons **My tasks**, **Agenda**, **Calendar** (a separate, indented item directly below Agenda), **History**, **Notifications**, **Sign out**; header button **＋ New task**. The signed-in account email is not always displayed, so confirm sign-in by the sidebar plus the **Your tasks** heading.
- **Tasks view** (heading **Your tasks**): task cards show title, schedule (`One time`, `Daily`, `Weekly · Tuesday`, `Monthly · day 31`, `Yearly · 12/25`), notes, and a **Next due**, **Scheduled for**, **Completed**, **No upcoming occurrence**, **Snoozed until**, or **Missed occurrence** value. A missed occurrence remains actionable until completed or the end of its scheduled local due day. Cards have **Edit**, **Complete**, **Snooze 30m** (only when due/missed), and **Archive** buttons. The **Search tasks by title or notes** field filters active and archived lists; no matches show **No tasks match your search** and **Clear search**. The **View archived** button toggles an **Archived tasks** list (**← Back to active tasks** returns) whose cards have **Restore** and **Delete permanently**; Edit is disabled there. Until loaded, the list shows **Loading your tasks…** or a **Couldn’t load your tasks** panel with **Retry**; action buttons disable while their request runs, and a disabled **Complete** shows helper text such as **Can be completed on the due day**. The **Reminders** panel (now at the top of the **Notifications** page, not below the task list) exposes **Browser alerts while open**, **In-app**, and (when server VAPID keys are configured) **Background push**. Background push includes an account preference and controls to set up/sync or remove the current browser subscription. When the server has email configured, an **Email** switch also appears (off for new accounts).
- **Agenda view** (heading **Upcoming agenda**): groups open occurrences due within the next seven days by the viewer’s local date, displays times in the viewer’s timezone (adding the task’s own time when its saved zone differs), and includes still-actionable occurrences from their local due day. **Complete** and **Snooze 30m** follow the same availability rules as the Tasks view.
- **Calendar view** (heading **Calendar**): use **Previous month** and **Next month** to browse the month grid. **Today** resets to the current month and opens **Tasks for this day** for today's date. Selecting another date opens that day's tasks, with **← Back to calendar** and **＋ New task** (hidden on days before today). The Calendar New task form defaults to a one-time task on the selected date. Task times are shown in the viewer’s timezone; projected future tasks keep **Complete** visible but disabled until an open occurrence can be completed.
- **New task / Edit task dialog** (`role="dialog"`): **Task name** (required, max 120), **Notes** (optional), **Repeats** (`Doesn't repeat`, `Every day`, `Every week`, `Every month`, `Every year`), **Due time**, and (for one-time tasks) **Due date**, then **Due weekday** (weekly), **Day of month** (monthly), or **Month** and **Day** (yearly). Buttons: **Create task** / **Save changes**, **Cancel**, and **Close** (×). The timezone is read-only: new tasks use the device timezone, while edits retain the task's saved timezone. Clicking the backdrop closes the dialog and discards input, except while a save is in progress.
- **History view** (**Task history**): rows show title, due date/time, and a status of **Completed**, **Completed late**, or **Missed**, with a per-row **Delete** button and **Load older history** at the bottom. **Clear history** appears when entries are listed and clears all completed/missed history, including entries not yet loaded by pagination; notifications and delivery records linked to those occurrences are also removed.
- **Notifications view**: each item is a button named `Mark <title> as read` while unread (shows **New**) and a separate `Delete notification: <title>` button. **Load older notifications** opens the next page. **Clear notifications** appears when items are listed and removes all of the signed-in user's notifications, including items not yet loaded, and their associated delivery records.
- **Feedback**: a toast (`role="status"`) disappears after about 3 seconds, so read it immediately after the action and also verify the card/list change. Typical messages: `Task added.`, `Task updated.`, `Nice work. That occurrence is complete.`, `Reminder snoozed for 30 minutes.`, `Task archived. Its history is still available.`, `Task restored.`, `Archived task and its history deleted.`, `History entry deleted.`, `History cleared.`, `Notification deleted.`, `Notifications cleared.`. Page-level failures show a dismissible `role="alert"` banner.
- **Native confirm dialogs** (accept to proceed) appear for **Archive**, **Delete permanently**, history **Delete** and **Clear history**, and notification **Delete** and **Clear notifications**. Bulk clear actions are irreversible; only use them for test-generated data unless the user explicitly requested clearing their existing data. **Complete**, **Snooze 30m**, and **Restore** do not ask for confirmation.

## Safety and scope

- Use only an account supplied by the user or explicitly designated for testing. For a broad test with no signed-in test account, create one through the UI using a unique `test-…@example.com` address and a throwaway password; passwords must be at least 10 characters and no more than 72 UTF-8 bytes. Never invent credentials for a real account.
- Prefer reusing a designated disposable test account. Registration and sign-in are limited to 10 requests per minute per IP, and failed sign-ins to 10 per 15 minutes per email and IP (plus 50 per hour per email, except in a browser that has already signed in to that account), and sign-ups may be closed (`REGISTRATION_ENABLED=false` returns `New sign-ups are closed.`): do not create repeated test accounts or rapidly retry failed sign-in/registration. Verify app/API readiness before a single retry.
- Never store account credentials in repository files or documentation. Use an account only when the user explicitly authorizes it, enter credentials through the app UI, and do not include them in logs or summaries.
- Treat tasks, history, notifications, reminder preferences, and account data as user data. Do not mutate existing data unless the user requested that specific operation. For smoke tests, create uniquely named test tasks and only mutate those tasks and test-generated notifications.
- Do not permanently delete tasks, history, notifications, or accounts to clean up a test unless explicitly requested. Never clean up through direct database access. The UI has no account-deletion flow; disclose any test account/data that remains.
- Never ask the user to paste a production password in chat. Have them enter it directly in the browser. Do not include passwords, cookies, tokens, or private account data in logs, screenshots, or summaries.

## Browser interaction and verification

- Prefer accessible roles, labels, and current page references over coordinates. Read the UI after each important action and verify the expected result before continuing.
- In the same browser tab, reloading restores the selected app section, Calendar month/day, and archived-task mode. Verify this when refresh persistence is in scope.
- Wait for expected values/states after saves instead of using short fixed sleeps. Controls may be disabled during a save; wait for them to become enabled and verify the saved value before another action.
- Browser page references may expire. Reopen the app origin, read the current page, and resume from its actual state. Do not blindly repeat an action because a page or reference disappeared.
- Native confirmation dialogs can interrupt clicks. Use the browser dialog handler and choose according to the requested action. An aborted-request log after handling a dialog does not establish whether the action succeeded; inspect or reload the relevant view.
- Keep actions with confirmations separate; do not combine multiple dialogs or unrelated state changes into one opaque automation sequence.
- If an action's outcome is ambiguous, verify it in the UI or report it as unverified. Do not claim success based only on a click or a request log.

## Account workflows

- Use the sign-in/create-account switch on the auth page as needed. Verify sign-in by checking the authenticated navigation/account state and expected tasks.
- Registration signs the new account in automatically. If the requested check is specifically to log in, sign out only from the disposable account just created, then enter those same credentials once and verify the authenticated navigation and **Your tasks** view. Do not repeat registration to test login.
- To test login persistence, sign out through the UI, verify the auth form appears, reload and verify the signed-out state remains, then sign in through the UI and verify the expected account/tasks return.
- Do not sign out an existing user merely to test authentication unless requested; use a designated test account.

## Task workflows

New task schedules use the device timezone and default to 10 minutes from the current device time. Editing a task retains its saved timezone; the timezone is not editable. Daily, weekly, monthly, and yearly schedules are supported. The first occurrence is today if its scheduled time is still ahead; otherwise it starts at the next matching schedule. Set **Due time** explicitly when timing matters. A one-time task more than a minute in the past is rejected with **Choose a time in the future.**; to get an immediately due one-time task, use the current minute.

1. Create a uniquely named task (for example, `Smoke Daily <yyyymmdd-hhmm>`) through **＋ New task** or **Create your first task**. Fill the labeled fields from the UI map, submit with **Create task**, and verify the new card and its schedule text. Weekly tasks need a weekday; monthly tasks need a day; yearly tasks need a month and day.
2. For recurrence coverage, create one test task for each frequency. The **Day of month** list offers days 1–31 in every month; a saved day 31 is clamped to the last day in shorter months and shown with a short-month note. The yearly **Day** list caps February at 28, so Feb 29 cannot be chosen. Monthly day 31 clamps to the final day of shorter months and can produce a schedule-adjustment notification.
3. Edit only a task created for this test (or the specific task the user asked to edit). Verify the updated title/details in its card after the save completes.
4. Complete a designated test occurrence and verify its success feedback and History entry. Only test snooze on a test task whose occurrence is due/missed; the control is intentionally unavailable earlier. Verify the displayed “Snoozed until” value. Each snooze adds 30 minutes from the later of now or the existing snooze deadline, capped at the end of the occurrence's scheduled local due day and at 24 hours ahead.
5. Archive only a designated test task. Verify it disappears from active tasks and appears under **View archived**. Restore it and verify it returns to the active list.
6. Permanent deletion is irreversible. Do it only when the user explicitly requests it for a deliberately disposable test task, and verify removal.

## Recommended smoke-test sequence

Use when asked to "test the frontend" without finer detail. Keep a short running log of each step and its observed result.

Calendar check: after reaching tasks, open Calendar, browse months, select a day, and confirm its task list. Use **Today** and confirm it opens today's task list; if reload persistence is in scope, reload in the same tab and verify the selected day remains.

1. Complete the first-run setup, then reach a designated test account (sign in, or register once with a unique `test-…@example.com`). Registration verifies account creation and signs in automatically; if login itself is in scope, sign out from this disposable account and sign back in once. Verify the **Your tasks** heading.
2. Create one task per frequency with unique names; verify each card.
3. Edit one task's title and notes; wait for `Task updated.` and the new title on the card.
4. Create a daily task due 2–3 minutes from now. Wait for the scheduler (ticks every 15 seconds) to mark it missed, then verify a reminder in **Notifications** and **Snooze 30m** on the card. Open missed occurrences repeat reminders every 10 minutes (each repeat or snooze expiry refreshes the same notification rather than adding one; repeats do not re-send email); snoozing pauses repeats until the 30-minute snooze reminder, then the 10-minute interval restarts. Complete it, then verify **Completed late** in **History**.
5. Mark only the notification created by this test as read.
6. Archive one test task (accept the confirm), verify it in **View archived**, restore it, verify it is back.
7. Toggle the theme, reload, and verify it persisted; set it back.
8. Sign out, verify the auth form, reload to confirm it stays signed out, then sign in again and verify the tasks are still there.
9. Report results using the format in **Finish and report**.

For a missed-task persistence check, use a disposable test task and verify its card still says **Missed occurrence** after signing out and back in while the task's scheduled local due day is ongoing. After that local day ends, verify the task advances to its next occurrence.

## History, notifications, and preferences

- Inspect **History** for the test account and verify the expected completed/missed occurrences. Load older history only when needed. Deleting an entry or clearing history also removes linked notifications and delivery records; get explicit confirmation before either action. Only clear all history when requested or when it contains test-generated data.
- In-app notifications are polled while signed in (approximately every 15 seconds; hidden tabs poll notifications only, and tasks/history/views reload when the tab becomes visible or the network returns; an offline note shows while offline). An open missed occurrence generates reminders every 10 minutes until completed; **Snooze 30m** pauses repeats until the snooze reminder, then starts a new 10-minute interval. Foreground browser alerts require permission granted through **Enable browser notifications**, In-app reminders enabled, and task_keeper open. For reminder tests, create a test occurrence due soon or wait until a test occurrence becomes missed. Background push and email require server configuration; do not claim their delivery unless configured and actually observed.
- Inspect **Notifications** without changing existing items. Clicking an unread notification marks it read; only mark a notification generated by the current test as read, unless the user requested otherwise. Confirm before deleting a notification. **Clear notifications** removes all of the signed-in user's notifications and associated delivery records, not only the displayed page; only use it on test-generated data unless the user explicitly requested a full clear.
- An **Email** switch appears under **Reminders** (top of the Notifications page) only when the server has SMTP configured; new accounts start with it off. Background push controls appear under **Reminders** (top of the Notifications page) only when server VAPID keys are configured. Do not claim external push delivery unless configured and actually observed.
- Preserve reminder preferences during smoke tests. Before testing a toggle, record its initial value, wait for the save to finish, restore the original value, and verify it after reload.

## Theme and responsive UI checks

- Dark mode is the default when no preference is saved; saved light/dark preferences should persist through navigation and reload.
- Inspect auth and signed-in views, including Calendar month and day views, at about 390 px and desktop width when responsive behavior is in scope. The Calendar month grid should fill its available content width and remain seven columns on mobile. Check horizontal overflow with `document.documentElement.scrollWidth <= document.documentElement.clientWidth`, and ensure cards/dialogs fit.
- The theme switch is in normal document flow, not fixed/sticky. On long pages scroll `.theme-footer` into view before judging whether it is visible. Restore any theme preference you changed.

## Finish and report

- Verify requested outcomes in the UI. Leave the app in a useful state, normally the task list or signed-out auth page depending on the request.
- Report as a short table or list of **step → result (passed, failed, or not tested) → evidence** (for example, the visible card text or toast). Include any UI defects found with the view, steps to reproduce, and viewport/theme.
- Summarize the flows tested and their visible results. State any unavailable browser, server, database, email, or push capability plainly; distinguish verified behavior from assumptions.
- Disclose any test account or test data that remains and why it could not be removed through the UI. Do not claim external notification delivery or account cleanup that was not verified.
