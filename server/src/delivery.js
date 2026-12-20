import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import * as webPush from 'web-push';
import { appUrl, emailConfigured, emailDailyLimit, pushConfigured } from './config.js';
import {
  buildDeliveryFailureUpdate,
  maxDeliveryAttempts,
  PermanentDeliveryError,
} from './deliveryRetry.js';
import { getDatabase, withMongoTransaction } from './db.js';
import { missedOccurrenceReminderEligible, notificationPreferences } from './reminderRules.js';
import { NoPushSubscriptionError, sendPendingPushSubscriptions } from './pushDelivery.js';
import { withTimeout } from './shutdown.js';

// Sends queued email and push notification deliveries. The scheduler creates the
// deliveries; this outbox claims, sends, retries and records them.

const sendTimeoutMs = 30_000;
// nodemailer's own limits: connecting (DNS, TCP, greeting and STARTTLS all fit in the connection
// timeout) and socket inactivity. The outer email timeout is longer than a full connection setup
// plus one stalled command, so nodemailer's coded error (which tells whether anything could have
// been sent) normally wins; it stays under the scheduler's 60-second shutdown wait.
const emailConnectionTimeoutMs = 20_000;
const emailSocketTimeoutMs = 30_000;

export const emailSendTimeoutMs = emailConnectionTimeoutMs + emailSocketTimeoutMs + 5_000;
// A claim is stale after five minutes without an update; renew well before that.
const claimRenewIntervalMs = 40_000;
export const deliveryConcurrency = 5;

// The email body: the reminder text, then a footer with a link back to the app (when
// APP_URL is set) and how to turn reminder emails off.
export function reminderEmailText(body, url = appUrl()) {
  const footer = ['--'];
  if (url) footer.push(`Open task_keeper: ${url}`);
  footer.push(
    'To stop reminder emails, turn off Email under Reminders at the top of the Notifications page.',
  );
  return `${body}\n\n${footer.join('\n')}`;
}

// Runs worker over items with at most `limit` in flight. Workers should handle their own errors;
// one that escapes does not stop the other items, and the returned promise settles only after
// every item has finished (so callers never overlap a still-running batch). It then rejects with
// the first escaped error.
export async function runWithConcurrency(items, limit, worker) {
  let next = 0;
  const errors = [];
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await worker(item);
      } catch (error) {
        errors.push(error);
      }
    }
  });
  await Promise.allSettled(lanes);
  if (errors.length) throw errors[0];
}

export function emailTransport() {
  const secure = process.env.EMAIL_SMTP_SECURE === 'true';
  return nodemailer.createTransport({
    host: process.env.EMAIL_SMTP_HOST,
    port: Number(process.env.EMAIL_SMTP_PORT),
    secure,
    requireTLS: !secure,
    auth: process.env.EMAIL_SMTP_USER
      ? { user: process.env.EMAIL_SMTP_USER, pass: process.env.EMAIL_SMTP_PASSWORD }
      : undefined,
    connectionTimeout: emailConnectionTimeoutMs,
    greetingTimeout: emailConnectionTimeoutMs,
    socketTimeout: emailSocketTimeoutMs,
  });
}

const connectFailureCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
// Commands nodemailer runs before the message body: a failure at one of them proves nothing was
// handed over. 'CONN' is not here: nodemailer also uses it for a socket error, close or idle
// timeout at any later point, so it is judged by its code below.
const beforeBodyCommands = /^(EHLO|HELO|LHLO|STARTTLS|AUTH(\s.*)?|MAIL FROM|RCPT TO)$/;
// Codes that only arise before the message body (outside DATA): DNS, TLS setup, login, envelope.
const beforeBodyCodes = new Set(['EDNS', 'ETLS', 'EAUTH', 'ENOAUTH', 'EENVELOPE']);
// Connection-phase timeouts (connect, greeting, TLS upgrade). A SOCKET_TIMEOUT can fire mid-DATA.
const setupTimeoutTypes = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT']);

function smtpReplyCode(error) {
  const code = Number(error.responseCode ?? String(error.response ?? '').match(/^\d{3}/)?.[0]);
  return Number.isInteger(code) ? code : undefined;
}

// Classifies an email send failure:
// - 'retry': nothing was handed to the SMTP server; retry later and forget the send-log row.
// - 'rejected': the server permanently refused the envelope (5xx to MAIL FROM or RCPT TO), so
//   nothing was sent; cancel without retrying and forget the send-log row.
// - 'uncertain': the message may have been sent (DATA or later, or an unknown point); never retry.
export function classifyEmailSendError(error) {
  if (!error || typeof error !== 'object') return 'uncertain';
  const command = typeof error.command === 'string' ? error.command : undefined;
  if (command === 'DATA') return 'uncertain';
  if (command && beforeBodyCommands.test(command)) {
    const replyCode = smtpReplyCode(error);
    if ((command === 'MAIL FROM' || command === 'RCPT TO') && replyCode >= 500) return 'rejected';
    return 'retry';
  }
  if (command && command !== 'CONN' && command !== 'API') return 'uncertain';
  if (beforeBodyCodes.has(error.code)) return 'retry';
  if (error.code === 'ETIMEDOUT' && command === 'CONN' && setupTimeoutTypes.has(error.timeoutType)) {
    return 'retry';
  }
  if (error.code !== 'ECONNECTION' && error.code !== 'ESOCKET') return 'uncertain';
  if (connectFailureCodes.has(error.originalCode)) return 'retry';
  if (error.response) return 'uncertain';
  // A socket reset or close mid-session may have happened after the message body was sent.
  return error.code === 'ECONNECTION'
    && !error.originalCode
    && !/unexpected|closed|reset|ended|timed? ?out/i.test(String(error.message))
    ? 'retry'
    : 'uncertain';
}

// True only when nodemailer definitely never handed the message to the SMTP server.
export function isUnsentEmailError(error) {
  return classifyEmailSendError(error) !== 'uncertain';
}

export async function sendDelivery(
  delivery,
  database = getDatabase(),
  { transaction = withMongoTransaction } = {},
) {
  const occurrenceId = delivery.notification?.sourceOccurrenceId
    ?? delivery.notification?.occurrenceId;
  if (occurrenceId) {
    const occurrence = await database.collection('occurrences').findOne({
      _id: occurrenceId,
      userId: delivery.userId,
    });
    const task = occurrence && await database.collection('tasks').findOne({
      _id: occurrence.taskId,
      userId: delivery.userId,
    });
    if (
      !occurrence
      || occurrence.status !== 'missed'
      || occurrence.supersededAt
      || occurrence.snoozedUntil
      || !task
      || task.archived
      || !missedOccurrenceReminderEligible(occurrence, task, new Date())
    ) return false;
  }
  const user = await database.collection('users').findOne({ _id: delivery.userId });
  if (!user) throw new PermanentDeliveryError('Notification recipient no longer exists');
  const preferences = notificationPreferences(user);
  if (!preferences[delivery.channel === 'email' ? 'emailEnabled' : 'systemEnabled']) return false;

  if (delivery.channel === 'email') {
    if (!emailConfigured()) throw new Error('Email SMTP settings are incomplete');
    if (delivery.priorSendStartedAt) {
      // A previous worker started this send and then lost its claim; it may have gone out.
      // Prefer a possibly missed email over a duplicate (missed reminders repeat anyway).
      console.error(`Notification delivery ${delivery._id} was interrupted mid-send; not resending email`);
      return false;
    }
    if (!await markDeliverySendStarted(delivery, database)) return false;
    // Counted before sending: an attempt counts once it may have gone out, whatever later
    // happens to the delivery row. A failed write throws before anything is sent.
    const attemptId = await reserveEmailSendAttempt(delivery, database, { transaction });
    if (!attemptId) throw new PermanentDeliveryError('Daily email limit reached');
    try {
      await withTimeout(emailTransport().sendMail({
        from: process.env.EMAIL_FROM,
        to: user.email,
        subject: delivery.title,
        text: reminderEmailText(delivery.body),
      }), emailSendTimeoutMs, 'Email send');
    } catch (error) {
      const outcome = classifyEmailSendError(error);
      const message = error instanceof Error ? error.message : 'SMTP send failed';
      if (outcome !== 'uncertain') {
        // Nothing reached the server, so the attempt does not count toward the daily limit.
        await forgetEmailSendAttempt(attemptId, delivery.userId, database);
        // A permanent refusal is cancelled; otherwise fail normally so the retry path clears
        // sendStartedAt.
        if (outcome === 'rejected') {
          throw new PermanentDeliveryError(`Email was refused by the mail server: ${message}`);
        }
        throw error;
      }
      console.error(
        `Email delivery ${delivery._id} has an uncertain send outcome; not retrying to avoid a duplicate: ${message}`,
      );
      throw new PermanentDeliveryError(
        'Email send outcome is uncertain; delivery was cancelled to prevent a duplicate',
      );
    }
    return;
  }

  if (!pushConfigured()) throw new Error('Browser push VAPID keys are not configured');
  const subscriptions = await database.collection('pushSubscriptions')
    .find({ userId: delivery.userId }).toArray();
  const deliveredSubscriptionIds = delivery.deliveredSubscriptionIds ?? [];
  if (!subscriptions.length && !deliveredSubscriptionIds.length) {
    throw new NoPushSubscriptionError();
  }
  webPush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  );
  const payload = JSON.stringify({
    title: delivery.title,
    body: delivery.body,
    url: '/',
    tag: delivery.notificationId,
  });
  if (!await markDeliverySendStarted(delivery, database)) return false;
  await sendPendingPushSubscriptions({
    subscriptions,
    deliveredSubscriptionIds,
    send: async (subscription) => {
      try {
        await withTimeout(
          webPush.sendNotification(subscription.subscription, payload, { timeout: sendTimeoutMs }),
          sendTimeoutMs + 5_000,
          'Push send',
        );
        return true;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          await database.collection('pushSubscriptions').deleteOne({
            _id: subscription._id,
            userId: delivery.userId,
          });
          return false;
        }
        throw error;
      }
    },
    markDelivered: async (subscriptionId) => {
      const result = await database.collection('notificationDeliveries').updateOne(
        deliveryClaimFilter(delivery),
        {
          $addToSet: { deliveredSubscriptionIds: subscriptionId },
          $set: { updatedAt: new Date() },
        },
      );
      if (!result.matchedCount) {
        throw new Error(`Notification delivery ${delivery._id} is no longer being processed`);
      }
    },
  });
}

// Every email send attempt that may have reached the SMTP server is logged in emailSendLog, which
// no user action deletes (deliveries and notifications can be deleted or replaced, so counting
// them would let a user reset the limit). Rows expire through a TTL index after a day plus margin.
//
// Checking the limit and logging the attempt is one transaction that also writes the user's
// document. Two instances reserving for the same user then conflict on that write, and MongoDB
// retries the loser, which sees the winner's row; a plain count-then-insert could let both pass.
// Returns the new log row's id, or null when the user already reached EMAIL_DAILY_LIMIT.
export async function reserveEmailSendAttempt(
  delivery,
  database,
  { transaction = withMongoTransaction, now = new Date() } = {},
) {
  const since = new Date(now.getTime() - 24 * 60 * 60_000);
  const limit = emailDailyLimit();
  return transaction(async (session) => {
    const user = await database.collection('users').updateOne(
      { _id: delivery.userId },
      { $set: { emailSendCheckedAt: now } },
      { session },
    );
    if (!user.matchedCount) throw new PermanentDeliveryError('Notification recipient no longer exists');
    const sendLog = database.collection('emailSendLog');
    const count = await sendLog.countDocuments({ userId: delivery.userId, sentAt: { $gte: since } }, { session });
    if (count >= limit) return null;
    const _id = randomUUID();
    await sendLog.insertOne({
      _id,
      userId: delivery.userId,
      deliveryId: delivery._id,
      sentAt: now,
    }, { session });
    return _id;
  });
}

// Only for errors that prove nothing was handed to the SMTP server.
async function forgetEmailSendAttempt(attemptId, userId, database) {
  try {
    await database.collection('emailSendLog').deleteOne({ _id: attemptId, userId });
  } catch (error) {
    console.error(`Failed to remove an unsent email attempt from the send log: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

async function markDeliverySendStarted(delivery, database) {
  // This atomic write is the linearization point between cancellation and dispatch.
  const result = await database.collection('notificationDeliveries').updateOne(
    {
      _id: delivery._id,
      ...(delivery.userId ? { userId: delivery.userId } : {}),
      status: 'sending',
      ...(delivery.claimId ? { claimId: delivery.claimId } : {}),
      sendStartedAt: { $exists: false },
    },
    { $set: { sendStartedAt: new Date(), updatedAt: new Date() } },
  );
  return result.matchedCount > 0;
}

function deliveryClaimFilter(delivery) {
  return {
    _id: delivery._id,
    ...(delivery.userId ? { userId: delivery.userId } : {}),
    status: 'sending',
    ...(delivery.claimId ? { claimId: delivery.claimId } : {}),
  };
}

async function recordDeliveryFailure(claimed, collection, error, missingConfiguration) {
  const message = error instanceof Error ? error.message : 'Notification delivery failed';
  if (!missingConfiguration) {
    console.error(`Notification delivery ${claimed._id} failed: ${message}`);
  }
  const update = buildDeliveryFailureUpdate({
    attempts: claimed.attempts,
    errorMessage: message,
    missingConfiguration,
  });
  // priorSendStartedAt stays: it records that an earlier claim may already have sent this email,
  // and only a requested resend (which queues a fresh delivery) may clear it.
  await collection.updateOne(
    deliveryClaimFilter(claimed),
    {
      ...update,
      $unset: { ...update.$unset, sendStartedAt: '' },
    },
  );
}

export async function processClaimedDelivery(
  claimed,
  {
    database,
    collection,
    transaction = withMongoTransaction,
    send = (delivery) => sendDelivery(delivery, database, { transaction }),
  },
) {
  let notification;
  try {
    notification = await database.collection('notifications')
      .findOne({ _id: claimed.notificationId, userId: claimed.userId });
  } catch (error) {
    await recordDeliveryFailure(claimed, collection, error, false);
    return;
  }

  if (!notification) {
    console.error(`Notification delivery ${claimed._id} has no linked notification; removing it`);
    await collection.deleteOne(deliveryClaimFilter(claimed));
    return;
  }

  let delivered;
  try {
    delivered = await send({
      ...claimed,
      title: notification.title,
      body: notification.body,
      notification,
    });
  } catch (error) {
    if (error instanceof PermanentDeliveryError) {
      await collection.updateOne(deliveryClaimFilter(claimed), {
        $set: { status: 'cancelled', lastError: error.message.slice(0, 1000), updatedAt: new Date() },
        $unset: { sendStartedAt: '' },
      });
      return;
    }
    // Missing configuration or a not-yet-registered browser waits without using attempts.
    const missingConfiguration = error instanceof NoPushSubscriptionError
      || (claimed.channel === 'email' ? !emailConfigured() : !pushConfigured());
    await recordDeliveryFailure(claimed, collection, error, missingConfiguration);
    return;
  }

  // The send has finished, so a failure to record it must not be treated as a send failure (that
  // would clear sendStartedAt and resend). The row stays 'sending' with sendStartedAt; once the
  // claim goes stale it is reclaimed as possibly sent (email) or with its delivered browsers
  // remembered (push), so nothing is sent twice.
  try {
    await collection.updateOne(
      deliveryClaimFilter(claimed),
      {
        $set: {
          status: delivered === false ? 'cancelled' : 'sent',
          lastError: null,
          updatedAt: new Date(),
        },
      },
    );
  } catch (error) {
    console.error(`Notification delivery ${claimed._id} finished but its status could not be saved: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

export async function processDeliveryOutbox({
  database = getDatabase(),
  now = new Date(),
  isActive = () => true,
  transaction = withMongoTransaction,
} = {}) {
  const collection = database.collection('notificationDeliveries');
  const staleSendingBefore = new Date(now.getTime() - 5 * 60_000);
  const configuredChannels = [
    ...(emailConfigured() ? ['email'] : []),
    ...(pushConfigured() ? ['system'] : []),
  ];
  await collection.updateMany(
    {
      status: 'sending',
      attempts: { $gte: maxDeliveryAttempts },
      updatedAt: { $lt: staleSendingBefore },
    },
    {
      $set: {
        status: 'failed',
        lastError: 'Delivery stopped after reaching the maximum number of attempts',
        updatedAt: now,
      },
      $unset: { claimId: '', sendStartedAt: '', priorSendStartedAt: '' },
    },
  );
  // A reminder refreshed while its delivery was mid-send asked for another send; once that send
  // has finished (or stopped), queue the row again as a fresh delivery.
  await collection.updateMany(
    { resendRequested: true, status: { $ne: 'sending' } },
    {
      $set: { status: 'pending', attempts: 0, lastError: null, retryAfter: now, updatedAt: now },
      $unset: {
        resendRequested: '',
        claimId: '',
        sendStartedAt: '',
        priorSendStartedAt: '',
        deliveredSubscriptionIds: '',
      },
    },
  );
  const deliveries = await collection.find({
    $or: [
      {
        status: { $in: ['pending', 'failed'] },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      },
      {
        status: 'waiting_for_configuration',
        channel: { $in: configuredChannels },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      },
      {
        status: 'sending',
        attempts: { $lt: maxDeliveryAttempts },
        updatedAt: { $lt: staleSendingBefore },
      },
    ],
  }).sort({ updatedAt: 1 }).limit(50).toArray();

  const handle = async (delivery) => {
    const stale = delivery.status === 'sending';
    const filter = stale
      ? {
        _id: delivery._id,
        status: 'sending',
        attempts: { $lt: maxDeliveryAttempts },
        updatedAt: { $lt: staleSendingBefore },
      }
      : {
        _id: delivery._id,
        status: { $in: ['pending', 'failed', 'waiting_for_configuration'] },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      };
    const claimId = randomUUID();
    // A stale claim may have begun sending: carry its sendStartedAt (or an earlier claim's marker)
    // into priorSendStartedAt in the same atomic write, so the new claim never blindly resends.
    // Other claims leave priorSendStartedAt untouched for the same reason.
    const claimed = stale
      ? await collection.findOneAndUpdate(
        filter,
        [
          {
            $set: {
              status: 'sending',
              claimId,
              updatedAt: new Date(),
              priorSendStartedAt: { $ifNull: ['$sendStartedAt', '$priorSendStartedAt'] },
              attempts: { $add: [{ $ifNull: ['$attempts', 0] }, 1] },
            },
          },
          { $unset: ['sendStartedAt'] },
        ],
        { returnDocument: 'after' },
      )
      : await collection.findOneAndUpdate(
        filter,
        {
          $set: { status: 'sending', claimId, updatedAt: new Date() },
          $unset: { sendStartedAt: '' },
          $inc: { attempts: 1 },
        },
        { returnDocument: 'after' },
      );
    if (!claimed) return;

    const heartbeat = setInterval(() => {
      void collection.updateOne(
        deliveryClaimFilter(claimed),
        { $set: { updatedAt: new Date() } },
      ).catch((error) => console.error('Failed to renew notification delivery claim', error));
    }, claimRenewIntervalMs);
    heartbeat.unref();
    try {
      await processClaimedDelivery(claimed, { database, collection, transaction });
    } catch (error) {
      console.error(`Notification delivery ${claimed._id} processing failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      clearInterval(heartbeat);
    }
  };
  // Different users are delivered concurrently (bounded); one user's deliveries stay in order.
  const byUser = new Map();
  for (const delivery of deliveries) {
    const key = delivery.userId ?? delivery._id;
    byUser.set(key, [...(byUser.get(key) ?? []), delivery]);
  }
  await runWithConcurrency([...byUser.values()], deliveryConcurrency, async (group) => {
    for (const delivery of group) {
      if (!isActive()) return;
      // A failure (for example claiming during a database blip) has finished before the next
      // delivery starts, so this user's sends stay sequential.
      try {
        await handle(delivery);
      } catch (error) {
        console.error(`Notification delivery ${delivery._id} could not be processed: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
  });
}
