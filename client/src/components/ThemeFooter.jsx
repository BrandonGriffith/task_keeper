export function ThemeFooter({ darkMode, onThemeChange }) {
  return (
    <footer className="theme-footer">
      <label className="theme-switch">
        <span>Dark mode</span>
        <input
          type="checkbox"
          role="switch"
          checked={darkMode}
          onChange={(event) => onThemeChange(event.target.checked)}
        />
        <span className="theme-switch-track" aria-hidden="true" />
      </label>
    </footer>
  );
}
