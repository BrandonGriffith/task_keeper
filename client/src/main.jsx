import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { listenForNotificationNavigation } from './push.js';
import './styles.css';

// A notification click can ask this window (if the service worker does not control it)
// to open the notification's link.
if ('serviceWorker' in navigator) listenForNotificationNavigation(navigator.serviceWorker, window);

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
