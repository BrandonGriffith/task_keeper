import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api as rawApi,
  createAuthenticatedApi,
  friendlyErrorMessage,
} from '../api.js';
import { signOutWithPushCleanup, unsubscribeCurrentPushSubscription } from '../push.js';

const authRetryDelaysMs = [250, 500, 1000, 2000, 4000];

// Owns the signed-in user, the authenticated API client, startup session check with
// retries, expiry handling and sign-out. Other slices are coordinated through two callbacks:
//   resetForActivation(nextUser): reset slice state/generations for a new (or null) user.
//   clearForSignOut(): clear all user data held by the slices.
export function useAuthSession({ resetForActivation, clearForSignOut }) {
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authRetryKey, setAuthRetryKey] = useState(0);
  const [pageError, setPageError] = useState('');
  // True only when the startup session check failed to reach the server, so a retry makes sense.
  const [startupRetryable, setStartupRetryable] = useState(false);
  const activeUserId = useRef(null);
  const sessionGeneration = useRef(0);
  const refreshGeneration = useRef(0);
  const callbacks = useRef(null);
  callbacks.current = { resetForActivation, clearForSignOut };

  function activateUser(nextUser) {
    activeUserId.current = nextUser?.id ?? null;
    sessionGeneration.current += 1;
    refreshGeneration.current += 1;
    callbacks.current.resetForActivation(nextUser);
    setUser(nextUser);
  }

  function clearUserData(message = '') {
    activateUser(null);
    callbacks.current.clearForSignOut();
    setStartupRetryable(false);
    setPageError(message);
  }

  const api = useMemo(() => createAuthenticatedApi(
    rawApi,
    () => activeUserId.current ? sessionGeneration.current : null,
    () => {
      clearUserData('Your session has expired; sign in again.');
      if ('serviceWorker' in navigator) {
        setAuthChecked(false);
        void unsubscribeCurrentPushSubscription(navigator.serviceWorker).catch((cause) => {
          console.error('Could not remove the expired session’s browser push subscription.', cause);
          if (!activeUserId.current) {
            setPageError('Your session expired, and this browser could not unsubscribe from push reminders. Sign in again to remove it.');
          }
        }).finally(() => {
          setAuthChecked(true);
        });
      }
    },
    // Built once on purpose so api keeps one identity; clearUserData only calls
    // through refs, so the first copy stays correct.
  ), []);

  useEffect(() => {
    let active = true;
    let retryTimer;

    async function checkSession() {
      let attempt = 0;
      while (active) {
        try {
          const result = await rawApi('/auth/me');
          if (active) {
            setPageError('');
            activateUser(result.user);
          }
          break;
        } catch (error) {
          if (!active) return;
          if (error.status === 401) break;
          if (error.status !== undefined && error.status < 500) {
            if (active) {
              setStartupRetryable(true);
              setPageError(friendlyErrorMessage(error));
            }
            break;
          }
          if (attempt >= authRetryDelaysMs.length) {
            if (active) {
              setStartupRetryable(true);
              setPageError(friendlyErrorMessage(error));
            }
            break;
          }
          await new Promise((resolve) => {
            retryTimer = window.setTimeout(resolve, authRetryDelaysMs[attempt]);
          });
          attempt += 1;
        }
      }
      if (active) setAuthChecked(true);
    }

    void checkSession();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
    };
  }, [authRetryKey]);

  async function signOut() {
    try {
      await signOutWithPushCleanup(
        'serviceWorker' in navigator ? navigator.serviceWorker : null,
        (endpoint) => api('/push-subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint }),
        }),
        () => api('/auth/logout', { method: 'POST', body: '{}' }),
      );
      clearUserData();
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  function handleSignedIn(account) {
    setStartupRetryable(false);
    setPageError('');
    activateUser(account);
  }

  function retryStartup() {
    setStartupRetryable(false);
    setPageError('');
    setAuthChecked(false);
    setAuthRetryKey((current) => current + 1);
  }

  return {
    user,
    authChecked,
    pageError,
    setPageError,
    startupRetryable,
    activeUserId,
    sessionGeneration,
    refreshGeneration,
    api,
    signOut,
    handleSignedIn,
    retryStartup,
  };
}
