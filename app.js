// UI state machine and DOM wiring.

import { missingConfigKeys } from './config.js';
import * as auth from './auth.js';
import * as api from './api.js';
import { ApiError } from './api.js';

const el = (id) => document.getElementById(id);

const SCREENS = ['config', 'signin', 'checking', 'denied', 'app'];
const PANELS = ['idle', 'busy', 'no-match', 'list', 'detail'];

// Remembered so "Back to matches" can restore the list without re-querying Drive.
let matches = [];
let term = '';

function showScreen(name) {
  for (const screen of SCREENS) {
    el(`screen-${screen}`).hidden = screen !== name;
  }
  el('app-header').hidden = name !== 'app';
}

function showPanel(name, busyText = 'Searching…') {
  for (const panel of PANELS) {
    el(`panel-${panel}`).hidden = panel !== name;
  }
  if (name === 'busy') el('busy-text').textContent = busyText;
}

function showError(message) {
  const node = el('error');
  node.textContent = message;
  node.hidden = false;
}

function clearError() {
  el('error').hidden = true;
  el('error').textContent = '';
}

// Anything that leaves the session unusable drops back to the sign-in screen; other
// failures keep the user where they are and just explain what went wrong.
function handleFailure(error) {
  if (error instanceof ApiError && (error.kind === 'expired' || error.kind === 'unauthenticated')) {
    // Not a deliberate sign-out: keep the remembered account and the existing grant.
    auth.clearSession();
    showScreen('signin');
    showError('Your session expired. Please sign in again.');
    return;
  }
  showError(error?.message || 'Something went wrong.');
}

async function enterApp() {
  showScreen('checking');
  el('checking-text').textContent = 'Checking your access…';
  clearError();

  try {
    await api.probeFolder();
  } catch (error) {
    // Drive returns 404 for both "missing" and "no access", so both land here.
    if (error instanceof ApiError && ['forbidden', 'not-found'].includes(error.kind)) {
      el('denied-email').textContent = auth.getEmail() ?? 'This account';
      showScreen('denied');
      return;
    }
    showScreen('signin');
    handleFailure(error);
    return;
  }

  el('user-email').textContent = auth.getEmail() ?? '';
  showScreen('app');
  showPanel('idle');
  el('search-input').focus();
}

async function signIn() {
  clearError();
  const button = el('sign-in');
  button.disabled = true;
  try {
    await auth.signIn();
    await enterApp();
  } catch (error) {
    showScreen('signin');
    showError(error?.message || 'Sign-in failed.');
  } finally {
    button.disabled = false;
  }
}

function signOut() {
  auth.signOut();
  matches = [];
  term = '';
  el('search-input').value = '';
  clearError();
  showScreen('signin');
}

async function showDetail(file, { fromList }) {
  showPanel('detail');
  el('detail-name').textContent = file.name;
  el('detail-link').href =
    file.webViewLink ?? `https://docs.google.com/spreadsheets/d/${file.id}/edit`;
  el('detail-back').hidden = !fromList;
  el('detail-refresh').dataset.fileId = file.id;
  await loadCreditScore(file.id);
}

async function loadCreditScore(spreadsheetId) {
  const scoreNode = el('detail-score');
  const hint = el('detail-empty-hint');
  scoreNode.textContent = '…';
  hint.hidden = true;

  try {
    const value = String(await api.readCreditScore(spreadsheetId)).trim();
    scoreNode.textContent = value === '' ? '—' : value;
    // A brand-new sheet always scores zero, because entries are added in Sheets.
    hint.hidden = !(value === '' || value === '0');
  } catch (error) {
    scoreNode.textContent = '—';
    handleFailure(error);
  }
}

function renderMatches() {
  const heading = el('list-heading');
  heading.textContent = `${matches.length} sheets match “${term}”:`;

  const list = el('match-list');
  list.textContent = '';
  for (const file of matches) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'link-button';
    // Sheet names are user-controlled, so they are only ever set as text.
    button.textContent = file.name;
    button.addEventListener('click', () => {
      showDetail(file, { fromList: true }).catch(handleFailure);
    });

    const item = document.createElement('li');
    item.append(button);
    list.append(item);
  }
  showPanel('list');
}

function presentResults(found) {
  matches = found;
  if (found.length === 0) {
    el('no-match-term').textContent = term;
    showPanel('no-match');
  } else if (found.length === 1) {
    return showDetail(found[0], { fromList: false });
  } else {
    renderMatches();
  }
  return Promise.resolve();
}

async function search(event) {
  event.preventDefault();
  clearError();

  term = el('search-input').value.trim();
  if (!term) return;

  el('search-button').disabled = true;
  showPanel('busy', 'Searching…');
  try {
    await presentResults(await api.searchByName(term));
  } catch (error) {
    showPanel('idle');
    handleFailure(error);
  } finally {
    el('search-button').disabled = false;
  }
}

async function create() {
  clearError();
  const button = el('create-button');
  button.disabled = true;
  showPanel('busy', 'Creating the sheet…');

  try {
    // Re-check first: a double-click, or somebody else creating the same sheet in
    // the meantime, must not produce a duplicate.
    const existing = await api.searchByName(term);
    if (existing.length > 0) {
      showError(`A sheet matching “${term}” already exists.`);
      await presentResults(existing);
      return;
    }

    const created = await api.createFromTemplate(term);
    await showDetail(created, { fromList: false });
  } catch (error) {
    showPanel('no-match');
    handleFailure(error);
  } finally {
    button.disabled = false;
  }
}

async function boot() {
  el('sign-in').addEventListener('click', signIn);
  el('sign-out').addEventListener('click', signOut);
  el('denied-sign-out').addEventListener('click', signOut);
  el('search-form').addEventListener('submit', search);
  el('create-button').addEventListener('click', () => void create());
  el('detail-back').addEventListener('click', renderMatches);
  el('detail-refresh').addEventListener('click', (event) => {
    void loadCreditScore(event.currentTarget.dataset.fileId);
  });

  const missing = missingConfigKeys();
  if (missing.length > 0) {
    const list = el('config-missing-list');
    for (const key of missing) {
      const item = document.createElement('li');
      item.textContent = key;
      list.append(item);
    }
    showScreen('config');
    return;
  }

  showScreen('checking');
  el('checking-text').textContent = auth.hasRememberedAccount()
    ? 'Restoring your session…'
    : 'Loading…';

  try {
    await auth.init();
  } catch (error) {
    showScreen('signin');
    showError(error.message);
    return;
  }

  // Skip a click if the browser still has a usable Google session. Returning false
  // is the ordinary first-visit outcome, so it is not treated as an error.
  if (await auth.trySilentSignIn()) {
    await enterApp();
    return;
  }
  showScreen('signin');
}

void boot();
