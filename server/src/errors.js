import {
  MongoClientClosedError,
  MongoError,
  MongoNetworkError,
  MongoNotConnectedError,
  MongoOperationTimeoutError,
  MongoServerClosedError,
  MongoServerSelectionError,
  MongoTopologyClosedError,
} from 'mongodb';

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const unavailableMessage = 'The service is temporarily unavailable. Please try again in a moment';
const retryAfterSeconds = '5';
// Driver errors meaning the database cannot be reached right now. MongoNetworkError covers
// MongoNetworkTimeoutError and the driver's PoolClearedError.
const databaseUnavailableErrorClasses = [
  MongoNetworkError,
  MongoServerSelectionError,
  MongoTopologyClosedError,
  MongoNotConnectedError,
  MongoClientClosedError,
  MongoServerClosedError,
  MongoOperationTimeoutError,
].filter((errorClass) => typeof errorClass === 'function');
// Name fallback for errors from another copy of the driver, where instanceof fails.
const databaseUnavailableErrorNames = new Set([
  'MongoServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoPoolClearedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
  'MongoClientClosedError',
  'MongoServerClosedError',
  'MongoOperationTimeoutError',
]);
// Server codes for a primary that is stepping down, unavailable, or shutting down.
const notPrimaryOrShutdownCodes = new Set([
  10107, // NotWritablePrimary
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
  11602, // InterruptedDueToReplStateChange
  189, // PrimarySteppedDown
  91, // ShutdownInProgress
  11600, // InterruptedAtShutdown
]);

// 503 for "the database is not connected / unreachable" so clients retry instead of seeing a 500.
export class DatabaseUnavailableError extends HttpError {
  constructor(message = 'MongoDB is not connected') {
    super(503, unavailableMessage);
    this.name = 'DatabaseUnavailableError';
    this.detail = message;
  }
}

export function isDatabaseUnavailableError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof DatabaseUnavailableError) return true;
  if (databaseUnavailableErrorClasses.some((errorClass) => error instanceof errorClass)) return true;
  if (databaseUnavailableErrorNames.has(error.name)) return true;
  if (!(error instanceof MongoError)) return false;
  // The driver labels errors that reset the connection pool (the server became unusable).
  if (error.hasErrorLabel?.('ResetPool')) return true;
  return notPrimaryOrShutdownCodes.has(error.code);
}

const fieldLabels = {
  email: 'email address',
  password: 'password',
  title: 'title',
  description: 'description',
  dueTime: 'due time',
  dueDate: 'due date',
  timezone: 'time zone',
  weeklyDay: 'weekday',
  monthlyDay: 'day of the month',
  yearlyMonth: 'month',
  yearlyDay: 'day of the month',
};

// Names the first invalid field the user can fix, without echoing any submitted values.
export function validationMessage(error) {
  const field = Array.isArray(error.issues) ? error.issues[0]?.path?.[0] : undefined;
  const label = typeof field === 'string' && Object.hasOwn(fieldLabels, field)
    ? fieldLabels[field]
    : null;
  return label ? `Check the ${label} and try again` : 'Request validation failed';
}

export function errorHandler(error, _request, response, _next) {
  if (error.name === 'ZodError') {
    return response.status(400).json({ error: validationMessage(error) });
  }
  if (error.type === 'entity.parse.failed') {
    return response.status(400).json({ error: 'Request body must contain valid JSON' });
  }
  if (error.type === 'entity.too.large') {
    return response.status(413).json({ error: 'Request body is too large' });
  }
  if (isDatabaseUnavailableError(error)) {
    // One line, no stack: an outage would otherwise flood the log on every request.
    console.error(`Database unavailable: ${error.detail ?? error.message}`);
    response.set('Retry-After', retryAfterSeconds);
    return response.status(503).json({ error: unavailableMessage });
  }
  if (error instanceof HttpError) {
    return response.status(error.statusCode).json({ error: error.message });
  }

  const status = Number.isInteger(error.statusCode)
    ? error.statusCode
    : Number.isInteger(error.status) ? error.status : 500;
  if (status < 400 || status > 599) {
    console.error(error);
    return response.status(500).json({ error: 'An unexpected server error occurred' });
  }
  console.error(error);
  return response.status(status).json({
    error: status >= 500 ? 'An unexpected server error occurred' : 'The request could not be completed',
  });
}
