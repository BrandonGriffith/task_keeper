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

- Secure per-user accounts, one-time and recurring tasks, timezone-aware scheduling, search, notes, snoozes, history, and archive/restore.
- Seven-day Agenda, Calendar month/day views, and paginated Notifications.
- In-app and foreground browser alerts, with optional email and background push.
- Responsive React UI with dark mode and keyboard-accessible task dialogs.

See [Features and behavior](./overview.md#features-and-behavior) and [Notifications](./overview.md#notifications) for complete behavior and delivery details.

## Environment variables

Set `MONGODB_URI` and a strong `JWT_SECRET` in the private `.env` file; see [Configure MongoDB Atlas](#configure-mongodb-atlas). The full list of defaults and optional proxy, Redis, email, and push settings is in [Configuration](./overview.md#configuration). Never commit or share `.env`.

See [overview.md](./overview.md) for detailed architecture, data model, API routes, dependencies, and scheduler behavior.
