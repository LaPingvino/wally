/* eslint-disable import/first */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { enableMapSet } from 'immer';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import { configClass, varsClass } from 'folds';

enableMapSet();

import './index.css';

import { trimTrailingSlash } from './app/utils/common';

import App from './app/pages/App';

// import i18n (needs to be bundled ;))
import './app/i18n';
import { pushSessionToSW } from './sw-session';
import { getFallbackSession } from './app/state/sessions';
import { isFramedCrossOrigin, renderFramedNotice } from './app/utils/frameGuard';

document.body.classList.add(configClass, varsClass);

// Register Service Worker
if ('serviceWorker' in navigator) {
  const swUrl =
    import.meta.env.MODE === 'production'
      ? `${trimTrailingSlash(import.meta.env.BASE_URL)}/sw.js`
      : `/dev-sw.js?dev-sw`;

  const sendSessionToSW = () => {
    const session = getFallbackSession();
    pushSessionToSW(session?.baseUrl, session?.accessToken);
  };

  // Send it NOW, before waiting on any promise. On a reload the page is already
  // controlled, but the first avatar requests go out while register()/ready()
  // are still pending — and a media request that reaches the worker before the
  // token does gets served unauthenticated. When we are not controlled yet this
  // call queues inside pushSessionToSW and lands on controllerchange.
  sendSessionToSW();

  navigator.serviceWorker.register(swUrl).then(sendSessionToSW);
  navigator.serviceWorker.ready.then(sendSessionToSW);
  // A worker update swaps the controller mid-session; the new one starts with no
  // sessions at all, so re-send rather than wait for it to ask.
  navigator.serviceWorker.addEventListener('controllerchange', sendSessionToSW);

  navigator.serviceWorker.addEventListener('message', (ev) => {
    const { type } = ev.data ?? {};

    if (type === 'requestSession') {
      sendSessionToSW();
    }
  });
}

const mountApp = () => {
  if (isFramedCrossOrigin(window)) {
    renderFramedNotice(document, window.location.href);
    return;
  }
  const rootContainer = document.getElementById('root');

  if (rootContainer === null) {
    console.error('Root container element not found!');
    return;
  }

  const root = createRoot(rootContainer);
  root.render(<App />);
};

mountApp();
