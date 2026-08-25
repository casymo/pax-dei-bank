// UI state machine and DOM wiring.

import { CUSTOMERS, missingConfigKeys } from './config.js';
import * as auth from './auth.js';
import * as api from './api.js';
import { ApiError } from './api.js';

const el = (id) => document.getElementById(id);

const SCREENS = ['config', 'signin', 'checking', 'denied', 'app'];

// The app screen has two independently switched columns, so a sheet can be open on
// the right while the list stays put on the left.
const LEFT_PANES = ['busy', 'no-match', 'list'];
const RIGHT_PANES = ['placeholder', 'detail'];

// Scores and entry values arrive as raw numbers now (see readSheetData), so the page does
// its own formatting. One instance each, not one per read: constructing an Intl formatter
// is the expensive part.
const scoreFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

// UTC on purpose. A Sheets serial number is a naive wall-clock reading in the
// spreadsheet's own timezone; converting it as if it were UTC and formatting it back in
// UTC reproduces exactly what the sheet shows. Formatting in the browser's zone would
// shift every entry by the local offset.
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

// Days between the Sheets epoch (1899-12-30) and the Unix epoch.
const SHEETS_EPOCH_OFFSET = 25569;

function formatSerialDate(serial) {
  // Rounded to the second: the time of day is a binary fraction of a day, so 14:30 would
  // otherwise land on 14:29:59.999.
  const date = new Date(Math.round((serial - SHEETS_EPOCH_OFFSET) * 86400) * 1000);
  // A whole serial is a date with no time of day, so do not print a spurious 00:00.
  return Number.isInteger(serial) ? dateFormat.format(date) : dateTimeFormat.format(date);
}

// An explicit + on a credit, so a button reads as a direction and not just a quantity.
// The minus comes from the formatter, which uses the locale's own sign.
function formatSigned(value) {
  return value > 0 ? `+${scoreFormat.format(value)}` : scoreFormat.format(value);
}

// Every customer sheet in the Customers folder, fetched once when the app opens. Filtering
// runs against this cache, so typing costs nothing.
let files = [];
let matches = [];
let term = '';
// Which sheet the right column is showing, so the list can mark it as current.
let selectedId = null;

// The predefined credit actions, read once when the app opens: the set does not depend on
// which customer is open, so the buttons are built once rather than on every selection.
let actions = [];
// The entry waiting for confirmation, or null. Carries the sheet it was raised against,
// so a click cannot be confirmed onto whatever sheet happens to be open by then.
let pendingEntry = null;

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
  // Not awaited: the actions are only needed once a sheet is open, and the list is what
  // the user is waiting for.
  void loadActions();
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
  actions = [];
  term = '';
  selectedId = null;
  el('search-input').value = '';
  resetEntry();
  el('action-buttons').textContent = '';
  showRight('placeholder');
  clearError();
  showScreen('signin');
}

async function showDetail(file) {
  selectedId = file.id;
  showRight('detail');
  // A confirmation raised against the previous sheet must not survive into this one, and
  // a comment typed for one account has no business being pre-filled for another.
  resetEntry();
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
  await loadSheetData(file.id);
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
    const t = CUSTOMERS.SCORE_MAX > 0 ? Math.min(score / CUSTOMERS.SCORE_MAX, 1) : 1;
    return { from: '--fg', to: '--score-pos', t };
  }

  const t = CUSTOMERS.SCORE_MIN < 0 ? Math.min(score / CUSTOMERS.SCORE_MIN, 1) : 1;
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

// A message in place of the table, for loading and for a failed read. Hiding the table
// with it means an empty frame is not left standing in either case.
function setHistoryStatus(message) {
  const status = el('history-status');
  status.textContent = message ?? '';
  status.hidden = message === null;
  el('history-scroll').hidden = message !== null;
}

function renderHistory(rows) {
  const body = el('history-rows');
  const fragment = document.createDocumentFragment();

  for (const row of rows) {
    const tr = document.createElement('tr');
    const cells = [
      {
        className: 'col-date',
        text: row.date === null ? row.dateText : formatSerialDate(row.date),
      },
      // An email is long next to a short date, so the column is ellipsised. That needs an
      // inner span to hang the cap on (see styles.css), and the full address goes on the
      // cell's tooltip so nothing is lost to the ellipsis.
      { className: 'col-author', text: row.author, title: row.author, clip: true },
      { className: 'col-comment', text: row.comment },
      { className: 'col-value', text: row.value === null ? '—' : scoreFormat.format(row.value) },
    ];
    for (const { className, text, title, clip } of cells) {
      const cell = document.createElement('td');
      cell.className = className;
      // Comments and authors are user-controlled, so they are only ever set as text.
      if (clip) {
        const inner = document.createElement('span');
        inner.textContent = text;
        cell.append(inner);
      } else {
        cell.textContent = text;
      }
      if (title) cell.title = title;
      tr.append(cell);
    }
    fragment.append(tr);
  }

  // One append rather than one per row, and one clear rather than removeChild in a loop.
  body.textContent = '';
  body.append(fragment);

  const box = el('history-scroll');
  // An empty sheet gets no bordered box holding nothing but column headings — the "no
  // entries yet" hint above it is the whole message.
  box.hidden = rows.length === 0;
  // Otherwise the previous sheet's scroll position carries over to a shorter table.
  box.scrollTop = 0;
}

async function loadSheetData(spreadsheetId) {
  const scoreNode = el('detail-score');
  const hint = el('detail-empty-hint');
  const count = el('history-count');

  scoreNode.textContent = '…';
  // Clear the tint up front, so the previous sheet's colour is not left sitting under
  // the placeholder — or under the em dash if this read fails.
  paintScore(scoreNode, null);
  hint.hidden = true;
  count.hidden = true;
  el('history-rows').textContent = '';
  setHistoryStatus('Loading…');

  try {
    const { score, history } = await api.readSheetData(spreadsheetId);
    // Clicking through the list faster than Sheets answers would otherwise let an older
    // response paint over a newer one — which matters more now that a whole table rides
    // on it than it did for a single number.
    if (spreadsheetId !== selectedId) return;

    scoreNode.textContent = score === null ? '—' : scoreFormat.format(score);
    paintScore(scoreNode, score);

    // Status cleared before rendering, not after: clearing it un-hides the table, and
    // renderHistory is what decides whether an empty one should be shown at all.
    setHistoryStatus(null);
    renderHistory(history);
    count.textContent = `${history.length} ${history.length === 1 ? 'entry' : 'entries'}`;
    count.hidden = history.length === 0;
    // Driven by the rows rather than by the score: a sheet whose entries happen to sum to
    // zero does have entries, and used to be told it had none.
    hint.hidden = history.length > 0;
  } catch (error) {
    if (spreadsheetId !== selectedId) return;
    scoreNode.textContent = '—';
    setHistoryStatus('The history could not be read.');
    handleFailure(error);
  }
}

function setActionsStatus(message) {
  const status = el('actions-status');
  status.textContent = message ?? '';
  status.hidden = message === null;
}

function setEntryStatus(message) {
  const status = el('entry-status');
  status.textContent = message ?? '';
  status.hidden = message === null;
}

// Clears the confirmation without touching the form fields, so cancelling a custom entry
// leaves what was typed in place to be adjusted.
function cancelEntry() {
  pendingEntry = null;
  el('entry-confirm').hidden = true;
  setEntryStatus(null);
}

// The stronger reset, for when the entry is finished with entirely: a written row, or a
// different sheet taking over the column, neither of which should leave a half-typed
// comment behind.
function resetEntry() {
  cancelEntry();
  el('custom-comment').value = '';
  el('custom-value').value = '';
}

// The actions are read once per session rather than per sheet — they are the same set
// whichever account is open.
//
// A failure here is deliberately not fatal and not routed through handleFailure: the
// custom form still works without them, and bouncing to the sign-in screen over a sheet
// nobody has opened yet would be a worse outcome than a line saying they are missing.
async function loadActions() {
  el('action-buttons').textContent = '';
  setActionsStatus('Loading actions…');

  try {
    actions = await api.readCreditActions();
  } catch {
    actions = [];
    setActionsStatus('The predefined actions could not be loaded.');
    return;
  }

  setActionsStatus(actions.length === 0 ? 'No predefined actions are configured.' : null);
  renderActions();
}

function renderActions() {
  const container = el('action-buttons');
  container.textContent = '';

  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'action';
    // Labels come from the actions sheet, so they are only ever appended as text.
    button.append(action.label);

    // The value rides along on the button: a label alone says what happened, not what it
    // costs, and the confirmation is easier to trust when it matches what was clicked.
    const value = document.createElement('span');
    value.className = 'action-value';
    value.textContent = formatSigned(action.value);
    button.append(value);

    button.addEventListener('click', () => requestEntry(action.comment, action.value));
    container.append(button);
  }
}

// The single funnel for the buttons and the custom form alike: validate, then ask.
// Nothing is written here — confirmEntry is the only thing that talks to Sheets.
function requestEntry(comment, value) {
  clearError();
  const trimmed = comment.trim();

  if (trimmed === '') {
    setEntryStatus('Enter a comment for the entry.');
    return;
  }
  if (!Number.isFinite(value)) {
    setEntryStatus('Enter a number for the value.');
    return;
  }
  // The form only exists inside the detail pane, so there is always a sheet open; this
  // guards the state, not the user.
  if (selectedId === null) return;

  pendingEntry = { spreadsheetId: selectedId, comment: trimmed, value };
  el('entry-confirm-text').textContent =
    `Add “${trimmed}” (${formatSigned(value)}) to ${el('detail-name').textContent}?`;
  setEntryStatus(null);
  el('entry-confirm').hidden = false;
  el('entry-confirm-add').focus();
}

async function confirmEntry() {
  if (pendingEntry === null) return;
  // showDetail already clears a pending entry when the column changes, so this only
  // catches a path that missed it — but writing to the wrong person's sheet is bad
  // enough to be worth checking twice.
  if (pendingEntry.spreadsheetId !== selectedId) {
    cancelEntry();
    return;
  }

  const { spreadsheetId, comment, value } = pendingEntry;
  const add = el('entry-confirm-add');
  const cancel = el('entry-confirm-cancel');

  clearError();
  add.disabled = true;
  cancel.disabled = true;
  setEntryStatus('Adding entry…');

  try {
    await api.appendEntry(spreadsheetId, {
      // Only ever absent if the userinfo call failed; an entry with a blank author is
      // still worth more than a refused one.
      author: auth.getEmail() ?? '',
      comment,
      value,
    });
    resetEntry();
    // The score is a SUM in the sheet, so re-reading is what shows the new total — and
    // it puts the new row in the table without building it here from what was sent.
    await loadSheetData(spreadsheetId);
  } catch (error) {
    // The confirmation stays up, so a transient failure can simply be retried.
    setEntryStatus(null);
    handleFailure(error);
  } finally {
    add.disabled = false;
    cancel.disabled = false;
  }
}

// How much one press of a stepper button, or of an arrow key in the field, moves the
// value by.
const VALUE_STEP = 0.1;

// What the replaced spinner buttons do. Written out rather than calling the input's own
// stepUp/stepDown, which throw InvalidStateError on a step="any" field — and the field
// stays step="any" on purpose: pinning it to 0.1 would make a typed 0.25 fail the
// browser's own validation and block the form, which is a worse trade than writing four
// lines of arithmetic.
function nudgeValue(direction) {
  const input = el('custom-value');
  const delta = direction * VALUE_STEP;
  const current = Number(input.value.trim());
  // An empty or unparsable field steps from zero, so the first press gives ±0.1 rather
  // than nothing at all.
  const next = input.value.trim() === '' || !Number.isFinite(current) ? delta : current + delta;
  // Rounded to shed the dust binary floats leave behind: 0.1 + 0.2 is not 0.3, and the
  // field would otherwise show all seventeen digits of the difference.
  input.value = String(Math.round(next * 1e6) / 1e6);
  // The buttons are out of the tab order, so focus has to be put somewhere deliberate.
  input.focus();
}

function submitCustomEntry() {
  const raw = el('custom-value').value.trim();
  // An empty or unparsable number input reads back as '', and Number('') is 0 — which
  // would quietly write a zero-value entry. NaN routes it to the validation message.
  requestEntry(el('custom-comment').value, raw === '' ? Number.NaN : Number(raw));
}

function renderMatches() {
  const count = matches.length;
  el('list-heading').textContent =
    term === ''
      ? `${count} ${count === 1 ? 'sheet' : 'sheets'}`
      : `${count} of ${files.length} sheets match “${term}”`;

  const empty = el('list-empty');
  empty.hidden = files.length > 0;
  empty.textContent = 'No customer sheets in this folder yet. Type a name to create one.';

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
    // Refresh picks up edits to the actions sheet too, so a changed button set does not
    // need a page reload.
    void loadActions();
    void loadSheetList();
  });
  el('create-button').addEventListener('click', () => void create());
  el('detail-refresh').addEventListener('click', (event) => {
    void loadSheetData(event.currentTarget.dataset.fileId);
  });
  // Same reasoning as the search form: an unhandled submit reloads the page, which here
  // costs a re-auth. This one does have a submit button, so Enter is the ordinary path.
  el('custom-entry-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitCustomEntry();
  });
  el('custom-value-up').addEventListener('click', () => nudgeValue(1));
  el('custom-value-down').addEventListener('click', () => nudgeValue(-1));
  // step="any" means the browser does nothing for the arrow keys, so the field would
  // otherwise be steppable by mouse only.
  el('custom-value').addEventListener('keydown', (event) => {
    const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
    if (direction === undefined) return;
    // Otherwise the caret jumps to one end of the field as well.
    event.preventDefault();
    nudgeValue(direction);
  });
  el('entry-confirm-add').addEventListener('click', () => void confirmEntry());
  el('entry-confirm-cancel').addEventListener('click', cancelEntry);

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
