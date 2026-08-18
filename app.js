// UI state machine and DOM wiring.

import { CONFIG, missingConfigKeys } from './config.js';
import * as auth from './auth.js';
import * as api from './api.js';
import { ApiError } from './api.js';

const el = (id) => document.getElementById(id);

const SCREENS = ['config', 'signin', 'checking', 'denied', 'app'];

// The app screen has two independently switched columns, so a sheet can be open on
// the right while the list stays put on the left.
const LEFT_PANES = ['busy', 'no-match', 'list'];
const RIGHT_PANES = ['placeholder', 'detail'];

// The score arrives as a raw number now (see readCreditScore), so the page does its own
// formatting. One instance, not one per read: constructing an Intl formatter is the
// expensive part.
const scoreFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

// Every spreadsheet in the folder, fetched once when the app opens. Filtering runs
// against this cache, so typing costs nothing.
let files = [];
let matches = [];
let term = '';
// Which sheet the right column is showing, so the list can mark it as current.
let selectedId = null;

function showScreen(name) {
  for (const screen of SCREENS) {
    el(`screen-${screen}`).hidden = screen !== name;
  }
  el('app-header').hidden = name !== 'app';
}

function showLeft(name, busyText = 'Loading…') {
  for (const pane of LEFT_PANES) {
    el(`left-${pane}`).hidden = pane !== name;
  }
  if (name === 'busy') el('busy-text').textContent = busyText;
}

function showRight(name) {
  for (const pane of RIGHT_PANES) {
    el(`right-${pane}`).hidden = pane !== name;
  }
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
  // Signing in as somebody else must not leave the previous account's sheet on screen.
  selectedId = null;
  showRight('placeholder');
  el('search-input').focus();
  await loadSheetList();
}

async function loadSheetList() {
  showLeft('busy', 'Loading sheets…');
  try {
    files = await api.listSpreadsheets();
  } catch (error) {
    files = [];
    matches = [];
    // Land on the list pane rather than an empty column, so "Refresh" is a working
    // retry. Deliberately not routed through applyFilter: with a filter typed that
    // would offer to create a sheet, which is the wrong suggestion when the problem
    // is that the folder could not be read at all.
    el('list-heading').textContent = '';
    el('list-empty').textContent = 'The sheet list could not be loaded.';
    el('list-empty').hidden = false;
    el('match-list').textContent = '';
    showLeft('list');
    handleFailure(error);
    return;
  }
  applyFilter();
}

// Case-insensitive substring match, done here rather than in the Drive query.
//
// Drive's `name contains 'x'` operator only does prefix matching on words, so it
// would not find "bank" when given "ank" — it cannot express "contains" in the
// ordinary sense. Filtering locally is exact and also avoids having to escape
// quotes into the `q` parameter. The cost is holding the whole folder listing in
// memory, which is fine at prototype scale but would need revisiting for thousands
// of files.
function filterByName(list, needle) {
  const lowered = needle.trim().toLowerCase();
  if (!lowered) return list;
  return list.filter((file) => file.name.toLowerCase().includes(lowered));
}

function applyFilter() {
  term = el('search-input').value.trim();
  matches = filterByName(files, term);

  // An active filter matching nothing is the create opportunity. An empty filter
  // matching nothing just means the folder is empty, which Create cannot help with
  // since there is no name to give the new sheet.
  if (matches.length === 0 && term !== '') {
    el('no-match-term').textContent = term;
    showLeft('no-match');
    return;
  }
  renderMatches();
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
  files = [];
  matches = [];
  term = '';
  selectedId = null;
  el('search-input').value = '';
  showRight('placeholder');
  clearError();
  showScreen('signin');
}

async function showDetail(file) {
  selectedId = file.id;
  showRight('detail');
  el('detail-name').textContent = file.name;
  el('detail-link').href =
    file.webViewLink ?? `https://docs.google.com/spreadsheets/d/${file.id}/edit`;
  el('detail-refresh').dataset.fileId = file.id;
  // Repaint the list so the highlight moves to this row. Cheap, and it keeps the
  // selected state derived from selectedId rather than tracked on DOM nodes.
  if (!el('left-list').hidden) renderMatches();
  // When the columns are stacked (narrow screens) the detail sits below the list, so
  // it would otherwise open off-screen.
  if (!matchMedia('(min-width: 52rem)').matches) {
    el('right-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  await loadCreditScore(file.id);
}

// Where a score sits on the colour ramp: neutral ink at zero, saturating towards green
// up to SCORE_MAX, and through orange at the halfway point to red down to SCORE_MIN.
//
// Returns a pair of theme variables and how far between them, rather than a colour,
// because the anchors differ per colour scheme — leaving the actual mix to CSS is what
// lets the score follow a light/dark switch without recomputing anything here. null
// means "no tint at all", which covers both zero and an unreadable score.
function rampFor(score) {
  if (score === null || !Number.isFinite(score) || score === 0) return null;

  if (score > 0) {
    // A misconfigured non-positive MAX cannot be divided by; treat any positive score
    // as fully saturated rather than producing NaN or a negative fraction.
    const t = CONFIG.SCORE_MAX > 0 ? Math.min(score / CONFIG.SCORE_MAX, 1) : 1;
    return { from: '--fg', to: '--score-pos', t };
  }

  const t = CONFIG.SCORE_MIN < 0 ? Math.min(score / CONFIG.SCORE_MIN, 1) : 1;
  // Orange is a waypoint, not an endpoint, so the negative half is two segments.
  return t <= 0.5
    ? { from: '--fg', to: '--score-mid', t: t * 2 }
    : { from: '--score-mid', to: '--score-neg', t: (t - 0.5) * 2 };
}

const RAMP_PROPS = ['--score-from', '--score-to', '--score-t'];

function paintScore(node, score) {
  const ramp = rampFor(score);
  if (!ramp) {
    // Removing the properties falls back to the plain --fg declaration in styles.css,
    // which is what zero and an unreadable score should both look like.
    for (const prop of RAMP_PROPS) node.style.removeProperty(prop);
    return;
  }
  node.style.setProperty('--score-from', `var(${ramp.from})`);
  node.style.setProperty('--score-to', `var(${ramp.to})`);
  node.style.setProperty('--score-t', `${ramp.t * 100}%`);
}

async function loadCreditScore(spreadsheetId) {
  const scoreNode = el('detail-score');
  const hint = el('detail-empty-hint');
  scoreNode.textContent = '…';
  // Clear the tint up front, so the previous sheet's colour is not left sitting under
  // the placeholder — or under the em dash if this read fails.
  paintScore(scoreNode, null);
  hint.hidden = true;

  try {
    const value = await api.readCreditScore(spreadsheetId);
    scoreNode.textContent = value === null ? '—' : scoreFormat.format(value);
    paintScore(scoreNode, value);
    // A brand-new sheet always scores zero, because entries are added in Sheets.
    hint.hidden = !(value === null || value === 0);
  } catch (error) {
    scoreNode.textContent = '—';
    handleFailure(error);
  }
}

function renderMatches() {
  const count = matches.length;
  el('list-heading').textContent =
    term === ''
      ? `${count} ${count === 1 ? 'sheet' : 'sheets'}`
      : `${count} of ${files.length} sheets match “${term}”`;

  const empty = el('list-empty');
  empty.hidden = files.length > 0;
  empty.textContent = 'No sheets in this folder yet. Type a name to create one.';

  const list = el('match-list');
  list.textContent = '';
  for (const file of matches) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'match';
    // Sheet names are user-controlled, so they are only ever set as text.
    button.textContent = file.name;
    if (file.id === selectedId) {
      button.classList.add('selected');
      // Tells screen readers which row the detail column belongs to; the highlight
      // alone would only convey that visually.
      button.setAttribute('aria-current', 'true');
    }
    button.addEventListener('click', () => {
      showDetail(file).catch(handleFailure);
    });

    const item = document.createElement('li');
    item.append(button);
    list.append(item);
  }
  showLeft('list');
}

async function create() {
  clearError();
  const button = el('create-button');
  button.disabled = true;
  showLeft('busy', 'Creating the sheet…');

  try {
    // Re-list first: a double-click, or somebody else creating the same sheet in the
    // meantime, must not produce a duplicate. One request refreshes the cache and
    // answers the duplicate question at the same time.
    files = await api.listSpreadsheets();
    if (filterByName(files, term).length > 0) {
      showError(`A sheet matching “${term}” already exists.`);
      applyFilter();
      return;
    }

    const created = await api.createFromTemplate(term);
    // Splice the new sheet into the cache so the list shows it without another round
    // trip. applyFilter has to run before showDetail: it turns the left column back
    // from "Creating…" into the list, which is what lets showDetail highlight the row.
    files = [...files, created].sort(api.compareByName);
    applyFilter();
    await showDetail(created);
  } catch (error) {
    showLeft('no-match');
    handleFailure(error);
  } finally {
    button.disabled = false;
  }
}

async function boot() {
  el('sign-in').addEventListener('click', signIn);
  el('sign-out').addEventListener('click', signOut);
  el('denied-sign-out').addEventListener('click', signOut);
  // A lone text input submits on Enter even with no submit button, and an unhandled
  // submit reloads the page — which here means signing in again.
  el('search-form').addEventListener('submit', (event) => event.preventDefault());
  el('search-input').addEventListener('input', () => {
    clearError();
    applyFilter();
  });
  el('list-refresh').addEventListener('click', () => {
    clearError();
    void loadSheetList();
  });
  el('create-button').addEventListener('click', () => void create());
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
