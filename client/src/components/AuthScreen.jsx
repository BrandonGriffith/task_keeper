import { useState } from 'react';
import { api as rawApi, friendlyErrorMessage } from '../api.js';
import { BrandMark } from './BrandMark.jsx';
import { ThemeFooter } from './ThemeFooter.jsx';

export function AuthScreen({
  brandIcon,
  onSignedIn,
  darkMode,
  onThemeChange,
  startupError,
  canRetryStartup = true,
  onRetryStartup,
  onClearStartupError,
}) {
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError('');
    onClearStartupError();
    if (mode === 'signup' && new TextEncoder().encode(password).length > 72) {
      setError('Password cannot exceed 72 UTF-8 bytes.');
      return;
    }
    setBusy(true);
    try {
      const result = await rawApi(`/auth/${mode === 'signup' ? 'register' : 'login'}`, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      onSignedIn(result.user);
    } catch (cause) {
      setError(friendlyErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="auth-card">
        <BrandMark variant={brandIcon} />
        <p className="eyebrow">A little more intentional</p>
        <h1>task_keeper</h1>
        <p className="muted">Keep the things you plan from slipping through the cracks.</p>
        <form onSubmit={submit} className="stack-form">
          <label>
            Email
            <input
              autoComplete="email"
              type="email"
              required
              maxLength="254"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          {/* The label names only the input; wrapping the button too would add it to the name. */}
          <div className="form-field">
            <label htmlFor="auth-password">Password</label>
            <span className="password-field">
              <input
                id="auth-password"
                aria-describedby={mode === 'signup' ? 'auth-password-help' : undefined}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                type={showPassword ? 'text' : 'password'}
                minLength="10"
                maxLength="128"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button
                type="button"
                className="quiet-button password-toggle"
                aria-pressed={showPassword}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((current) => !current)}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </span>
            {mode === 'signup' && (
              <small id="auth-password-help">Use at least 10 characters and no more than 72 UTF-8 bytes.</small>
            )}
          </div>
          {startupError && (
            <>
              <p className="error-message" role="alert">{startupError}</p>
              {canRetryStartup && (
                <button type="button" className="text-button" onClick={onRetryStartup}>
                  Retry connection
                </button>
              )}
            </>
          )}
          {error && <p className="error-message" role="alert">{error}</p>}
          <button className="primary-button" disabled={busy}>
            {busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <p className="auth-switch">
          {mode === 'signup' ? 'Already have an account?' : 'New to task_keeper?'}
          {' '}
          <button
            type="button"
            className="text-button"
            onClick={() => {
              // Start the other form fresh: no password carried over or left visible, and no
              // message that belonged to the previous form.
              setMode(mode === 'signup' ? 'login' : 'signup');
              setPassword('');
              setShowPassword(false);
              setError('');
              onClearStartupError();
            }}
          >
            {mode === 'signup' ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </div>
      <ThemeFooter darkMode={darkMode} onThemeChange={onThemeChange} />
    </main>
  );
}
