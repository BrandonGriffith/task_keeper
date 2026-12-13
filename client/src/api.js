export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    if (status !== undefined) this.status = status;
  }
}

export const genericErrorMessage = 'Something went wrong. Please try again.';
// Shown when a change succeeded but reloading the data afterwards failed.
export const savedButNotLoadedMessage = 'Your change was saved, but the latest data could not be loaded. Please refresh.';

export function friendlyErrorMessage(error, fallback = genericErrorMessage) {
  return error instanceof ApiError && error.message ? error.message : fallback;
}

export async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      ...options,
      credentials: 'same-origin',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new ApiError('Could not connect to Task Keeper. Check your connection and try again.');
  }

  if (response.status === 204) return null;
  let data;
  try {
    const body = await response.json();
    data = body && typeof body === 'object' ? body : {};
  } catch {
    if (response.ok) {
      throw new ApiError('The server returned an invalid response. Please try again.');
    }
    data = {};
  }
  if (!response.ok) {
    const message = response.status >= 500
      ? 'Something went wrong. Please try again.'
      : data.error || 'The request could not be completed.';
    throw new ApiError(message, response.status);
  }
  return data;
}

export function createAuthenticatedApi(send, getSessionKey, onSessionExpired) {
  return async (...args) => {
    const requestSessionKey = getSessionKey();
    try {
      return await send(...args);
    } catch (error) {
      if (error.status === 401 && requestSessionKey !== null && getSessionKey() === requestSessionKey) {
        onSessionExpired();
      }
      throw error;
    }
  };
}

export async function refreshAfterMutation(refresh, reportFailure) {
  try {
    await refresh();
  } catch (error) {
    reportFailure(error);
  }
}
