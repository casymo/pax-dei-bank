// Google sign-in via Google Identity Services (GIS).
//
// GitHub Pages is static hosting, so there is no backend and no client secret. The
// browser asks GIS for a short-lived OAuth access token and calls the Drive and
// Sheets REST APIs with it directly.
//
// The token lives in a module variable and is deliberately never persisted to
// localStorage or sessionStorage: it would be exfiltratable via XSS and buys
// nothing here. Tokens last about an hour and this flow issues no refresh token,
// so re-authorising is a normal part of the lifecycle.

import { CONFIG } from './config.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';

const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/drive',
].join(' ');

// Only the signed-in address is remembered across reloads, and only so it can be
// passed to Google as an account hint. The access token itself is deliberately never
// persisted: localStorage is scoped to the origin, and pcosel.github.io is shared
// with every other project site hosted there, so an XSS in any of them could read a
// stored drive-scoped token. A silent re-grant gets the same result without that.
const STORED_EMAIL_KEY = 'paxdei.lastEmail';

let tokenClient = null;
let accessToken = null;
let email = null;

function readStoredEmail() {
  try {
    return localStorage.getItem(STORED_EMAIL_KEY);
  } catch {
    // Private-browsing modes and blocked storage throw rather than returning null.
    return null;
  }
}

function writeStoredEmail(value) {
  try {
    if (value) localStorage.setItem(STORED_EMAIL_KEY, value);
    else localStorage.removeItem(STORED_EMAIL_KEY);
  } catch {
    // Not being able to remember the address is not worth failing over.
  }
}

// GIS reports token results through the client-level callbacks configured at init
// time rather than per request, so the in-flight request is tracked here.
let pending = null;

function settle(error, token) {
  const request = pending;
  pending = null;
  if (!request) return;
  if (error) request.reject(error);
  else request.resolve(token);
}

function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () =>
      reject(new Error('Could not load Google sign-in. Check your network connection.'));
    document.head.append(script);
  });
}

export async function init() {
  if (tokenClient) return;
  await loadGisScript();

  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.CLIENT_ID,
    scope: SCOPES,
    // Pre-targets the last account used, so a prompt goes straight there instead of
    // showing a chooser. Ignored by Google if the address is not signed in.
    hint: readStoredEmail() ?? undefined,
    callback: (response) => {
      if (response.error) {
        settle(new Error(response.error_description || response.error));
        return;
      }
      accessToken = response.access_token;
      settle(null, accessToken);
    },
    // Fires for problems outside the OAuth response itself, such as the user
    // closing the popup or the browser blocking it.
    error_callback: (error) => {
      settle(new Error(error?.message || 'Sign-in was cancelled.'));
    },
  });
}

function requestToken({ silent }) {
  // A second concurrent request would overwrite the first one's callbacks, so
  // callers share the in-flight promise instead.
  if (pending) return pending.promise;

  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  pending = { resolve, reject, promise };

  try {
    // prompt: '' asks GIS to reuse the existing grant without showing the consent
    // screen again. It still falls back to a prompt if consent is genuinely needed.
    tokenClient.requestAccessToken(silent ? { prompt: '' } : {});
  } catch (error) {
    settle(error instanceof Error ? error : new Error(String(error)));
  }

  return promise;
}

export async function signIn() {
  await init();
  await requestToken({ silent: false });
  await fetchEmail();
  return accessToken;
}

// Used by the API layer to recover from an expired token without user interaction.
export async function refreshToken() {
  await init();
  return requestToken({ silent: true });
}

// Attempted once on page load so a reload does not cost a click. Succeeds when the
// user still has a live Google session and has already granted these scopes;
// otherwise it fails and the caller falls back to the sign-in button. Failure here
// is an ordinary outcome, not an error worth showing.
// Whether a previous session left an address behind, i.e. whether a silent sign-in
// is worth attempting at all.
export function hasRememberedAccount() {
  return Boolean(readStoredEmail());
}

export async function trySilentSignIn() {
  if (!hasRememberedAccount()) return false;
  try {
    await refreshToken();
    await fetchEmail();
    return Boolean(accessToken);
  } catch {
    return false;
  }
}

export async function fetchEmail() {
  if (!accessToken) return null;
  try {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return null;
    const profile = await response.json();
    email = profile.email ?? null;
    writeStoredEmail(email);
  } catch {
    // The signed-in address is a nicety; failing to read it must not block the app.
    email = null;
  }
  return email;
}

export function getToken() {
  return accessToken;
}

export function getEmail() {
  return email;
}

// Drops the in-memory session but keeps the remembered address and leaves the grant
// intact, so recovering from an expired token costs one click on the right account
// rather than a fresh trip through the consent screen.
export function clearSession() {
  accessToken = null;
  email = null;
}

export function signOut() {
  const token = accessToken;
  accessToken = null;
  email = null;
  // Forgetting the address is what makes sign-out stick: without it the next load
  // would silently sign the same person back in.
  writeStoredEmail(null);
  // The hint is fixed at init time, so the client has to be rebuilt or the next
  // sign-in would still pre-select the account just signed out of — which is exactly
  // what "use a different account" needs to avoid.
  tokenClient = null;
  if (token && window.google?.accounts?.oauth2) {
    google.accounts.oauth2.revoke(token);
  }
}
