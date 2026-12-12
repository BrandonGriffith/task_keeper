import './config.js';
import { createServer } from 'node:http';
import app from './app.js';
import { existsSync } from 'node:fs';
import { assertRuntimeConfig, logSecurityWarnings } from './config.js';
import { closeDatabase, connectToDatabase } from './db.js';
import { closeRedis, connectToRedis } from './redis.js';
import { runCleanupSteps } from './shutdown.js';
import { startScheduler, stopScheduler } from './scheduler.js';

assertRuntimeConfig();
logSecurityWarnings({
  servingBuild: !process.argv.includes('--trust-local-dev-proxy')
    && existsSync(new URL('../../build/index.html', import.meta.url)),
});
const port = Number(process.env.PORT || 3001);
const server = createServer(app);
const databaseRetryDelayMs = 5_000;
let shutdownRequested = false;
let connectionAttempt;
let redisConnectionAttempt;

async function connectToDatabaseWithRetry() {
  while (!shutdownRequested) {
    connectionAttempt = connectToDatabase();
    try {
      await connectionAttempt;
      connectionAttempt = undefined;
      console.log('MongoDB connected');
      if (!shutdownRequested) startScheduler();
      return;
    } catch (error) {
      connectionAttempt = undefined;
      if (shutdownRequested) return;
      console.error(`MongoDB connection failed; retrying in ${databaseRetryDelayMs / 1000} seconds`, error);
      await new Promise((resolve) => setTimeout(resolve, databaseRetryDelayMs));
    }
  }
}

function onListening() {
  console.log(`task_keeper API listening on http://localhost:${port}`);
  redisConnectionAttempt = connectToRedis();
  void connectToDatabaseWithRetry();
}

if (process.env.HOST) server.listen(port, process.env.HOST, onListening);
else server.listen(port, onListening);

async function shutdown(signal) {
  if (shutdownRequested) return;
  console.log(`${signal} received; shutting down`);
  shutdownRequested = true;
  const schedulerStopped = stopScheduler();
  server.close(async (error) => {
    if (error) {
      console.error('Failed to close HTTP server cleanly', error);
      process.exitCode = 1;
    }
    if (connectionAttempt) {
      await connectionAttempt.catch(() => {});
    }
    const cleanupSteps = [
      { name: 'Scheduler', run: () => schedulerStopped },
      { name: 'Redis', run: closeRedis },
      ...(redisConnectionAttempt
        ? [{ name: 'Redis connection', run: () => redisConnectionAttempt }]
        : []),
      { name: 'MongoDB', run: closeDatabase },
    ];
    const cleanupSucceeded = await runCleanupSteps(
      cleanupSteps,
      (resource, cleanupError) => {
        console.error(`Failed to close ${resource} cleanly`, cleanupError);
      },
    );
    if (!cleanupSucceeded) process.exitCode = 1;
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
