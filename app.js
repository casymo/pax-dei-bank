// UI state machine and DOM wiring.

import { CUSTOMERS, missingConfigKeys } from './config.js';
import * as auth from './auth.js';
import * as api from './api.js';
import { ApiError } from './api.js';
import { newId } from './ids.js';

// Throws rather than handing back null. Every caller reaches straight for a property, so a
// missing id is fatal either way — but "Cannot set properties of null" does not say which
// element, and on a page with no build step a missing one has essentially one cause: this
// file and index.html are different versions, which is what a browser holding one of them
// in cache produces after an edit to the other. So the message names both the id and that.
const el = (id) => {
  const node = document.getElementById(id);
  if (node === null) {
    throw new Error(
      `index.html has no element with id "${id}". It and app.js are out of step — reload ` +
        `with the cache bypassed (Ctrl+Shift+R).`,
    );
  }
  return node;
};

const SCREENS = ['config', 'signin', 'checking', 'denied', 'app'];

// The app screen has two independently switched columns, so a sheet can be open on
// the right while the list stays put on the left.
const LEFT_PANES = ['busy', 'no-match', 'list'];
const RIGHT_PANES = ['placeholder', 'detail'];

// Scores and entry values arrive as raw numbers now (see readSheetData), so the page does
// its own formatting. One instance each, not one per read: constructing an Intl formatter
// is the expensive part.
const scoreFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

// A loan's interest rate, which arrives as the fraction its Percent-formatted cell holds.
// style: 'percent' does the ×100 itself, so 0.05 prints as "5.00%" — the same string the
// sheet shows, and the mirror of the rate / 100 in writeLoanInfo. Both bounds fixed at two
// digits so a column of rates lines up.
const rateFormat = new Intl.NumberFormat(undefined, {
  style: 'percent',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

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
// Its name, kept here rather than read back off the heading when needed: it is written into
// a loan sheet as the loanee, and a value that gets written should not come from the DOM.
let selectedName = '';

// The predefined credit actions, read once when the app opens: the set does not depend on
// which customer is open, so the buttons are built once rather than on every selection.
let actions = [];
// The entry waiting for confirmation, or null. Carries the sheet it was raised against,
// so a click cannot be confirmed onto whatever sheet happens to be open by then.
let pendingEntry = null;
// The same, for a loan. Carries the customer's name as well, since that is written into the
// loan sheet and must be the name that was on screen when the button was pressed.
let pendingLoan = null;
// Whether the open customer's sheet has a Loans tab. Tracked rather than left to the Add
// button's disabled state: a disabled default button suppresses implicit submission in
// current browsers, but that is a thin thing to rest a write on.
let loansTabPresent = false;

// How many loans are shown, and read, at a time. Small because each row on the page is a
// request of its own against that loan's own spreadsheet (see api.readLoanInfo) — so this is
// a request budget per page turn, not just how tall the table is allowed to get.
const LOAN_PAGE_SIZE = 5;

// The open customer's Loans tab: { id, fileId } per row, or null when the sheet has no such
// tab. Held rather than passed straight through to the renderer, because turning a page has
// to re-render from it without re-reading anything.
let loans = [];
// Which page of that list is on screen, zero-based.
let loanPage = 0;
// fileId -> { state: 'loading' | 'ready' | 'error', info, message }. What makes paging back to
// a page already read cost nothing. Belongs to the open customer, so it is emptied by every
// read of one — a Refresh is meant to fetch the figures again, not to show them from here.
const loanInfo = new Map();
// The rows of the page currently on screen, as { loan, tr }. An arriving read finds its own
// row through this and patches that row alone: re-rendering the page around it would rebuild
// the other four rows' links and drop focus out from under anyone tabbing through them.
let loanRowsPage = [];
// A loan id whose page should be opened by the next render, or null. Set after a loan is
// added: the list is in the Loans tab's own append order, so a new loan is on the last page,
// which is not the page you were looking at.
let loanReveal = null;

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
  selectedName = '';
  resetLoansState();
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
  selectedName = '';
  resetLoansState();
  el('search-input').value = '';
  resetEntry();
  resetLoan();
  el('action-buttons').textContent = '';
  showRight('placeholder');
  clearError();
  showScreen('signin');
}

async function showDetail(file) {
  selectedId = file.id;
  selectedName = file.name;
  showRight('detail');
  // A confirmation raised against the previous sheet must not survive into this one, and
  // a comment typed for one account has no business being pre-filled for another. The same
  // goes for a half-filled loan — and for the loans read against whoever was here before,
  // page number included: this customer's own list starts at its first page.
  resetEntry();
  resetLoan();
  resetLoansState();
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

// The cell builder the history and the loans table share. `clip` hangs the text on an inner
// span, which is what an ellipsised column needs: both tables are auto-layout, where a
// max-width on the cell itself is only a suggestion the column-width algorithm may ignore.
function appendCells(tr, cells) {
  for (const { className, text, title, clip } of cells) {
    const cell = document.createElement('td');
    cell.className = className;
    // Everything in either table comes out of a sheet, so it is only ever set as text.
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
}

function renderHistory(rows) {
  const body = el('history-rows');
  const fragment = document.createDocumentFragment();

  for (const row of rows) {
    const tr = document.createElement('tr');
    appendCells(tr, [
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
    ]);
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

// A message in place of the loan list, for loading, for a failed read, and for a customer
// sheet that has no Loans tab at all.
function setLoansStatus(message) {
  const status = el('loans-status');
  status.textContent = message ?? '';
  status.hidden = message === null;
}

// The loans state that belongs to whichever customer is open, rather than to the app: reset
// when the detail column changes hands, alongside selectedId itself.
function resetLoansState() {
  loans = [];
  loanPage = 0;
  loanReveal = null;
  loanInfo.clear();
  loanRowsPage = [];
  loansTabPresent = false;
}

// Both hidden together, and hidden rather than left empty: the box carries a border and the
// pager a line of its own, either of which would otherwise stand there under the message as
// an empty frame.
function hideLoansTable() {
  el('loan-rows').textContent = '';
  el('loan-box').hidden = true;
  el('loan-pager').hidden = true;
  loanRowsPage = [];
}

// null means the sheet has no Loans tab — one from before loans existed, which has to have
// one added by hand. Adding is disabled there rather than left to fail: the loan sheet would
// be created and then have nowhere to be recorded.
function renderLoans(list) {
  loans = list;
  const count = el('loans-count');

  if (list === null) {
    setLoansStatus('This sheet has no Loans tab yet, so loans cannot be added to it.');
    count.hidden = true;
    hideLoansTable();
    loansTabPresent = false;
    el('loan-add').disabled = true;
    return;
  }

  setLoansStatus(list.length === 0 ? 'No loans yet.' : null);
  count.textContent = `${list.length} ${list.length === 1 ? 'loan' : 'loans'}`;
  count.hidden = list.length === 0;
  loansTabPresent = true;
  el('loan-add').disabled = false;

  if (list.length === 0) {
    hideLoansTable();
    return;
  }

  // Which page to land on. A just-added loan wins; otherwise stay where you were, clamped —
  // a Refresh whose list came back shorter, or a customer whose tab has fewer pages than the
  // one before, must not leave the table showing a page that no longer exists.
  const lastPage = Math.ceil(list.length / LOAN_PAGE_SIZE) - 1;
  const revealed = loanReveal === null ? -1 : list.findIndex((loan) => loan.id === loanReveal);
  loanReveal = null;
  loanPage = revealed >= 0 ? Math.floor(revealed / LOAN_PAGE_SIZE) : Math.min(loanPage, lastPage);

  el('loan-box').hidden = false;
  renderLoanPage();
  loadLoanPage();
}

// What a row says while it has no figures to show. 'unlinked' is not a failure: the id is
// real, its row on the Loans tab simply carries no file id to read anything from.
const LOAN_NOTES = {
  loading: 'Loading…',
  error: 'This loan could not be read.',
  unlinked: 'No file id on the Loans tab.',
};

// The id cell — the whole of what the customer's own sheet knows about the loan, and the link
// out to the loan's sheet. The same reasoning as the chips this table replaced: a row with a
// file id is a link, one without was typed by hand and has nothing to open.
function loanIdCell(loan) {
  const cell = document.createElement('td');
  cell.className = 'col-loan-id';

  const node = document.createElement(loan.fileId === '' ? 'span' : 'a');
  // Ids come out of the sheet, so they are only ever set as text.
  node.textContent = loan.id;

  if (loan.fileId === '') {
    node.className = 'loan-unlinked';
    node.title = 'No file id on the Loans tab, so this loan cannot be opened from here.';
  } else {
    node.className = 'loan-link';
    node.href = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(loan.fileId)}/edit`;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
  }

  cell.append(node);
  return cell;
}

// Everything after the id cell, which is the part a loan's own read decides. Called once as
// the page is built — where the loan is usually still loading — and again when that read
// lands, so a row's waiting state and its filled state are built by one function.
function fillLoanRow(tr, loan) {
  while (tr.children.length > 1) tr.lastElementChild.remove();

  const entry = loan.fileId === '' ? { state: 'unlinked' } : loanInfo.get(loan.fileId);

  if (entry?.state !== 'ready') {
    // One cell across all four figure columns: not one of them has a value to show, and four
    // separate "Loading…"s would read as four separate facts.
    const note = document.createElement('td');
    note.className = 'loan-note';
    note.colSpan = 4;
    note.textContent = LOAN_NOTES[entry?.state ?? 'loading'];
    // Google's own wording, which is too long for a cell but is the only thing that says
    // whether this was a deleted file, a renamed Information tab or a permission problem.
    if (entry?.message) note.title = entry.message;
    tr.append(note);
    return;
  }

  // An em dash for every field a loan sheet does not have, rather than a blank cell: a loan
  // whose own row was never written — the state confirmLoan's second failure message leaves
  // behind — is otherwise four empty columns that read as the page having gone wrong.
  const { info } = entry;
  appendCells(tr, [
    {
      className: 'col-date',
      text: info.issued === null ? info.issuedText || '—' : formatSerialDate(info.issued),
    },
    // Ellipsised with the full address on the tooltip, the same treatment the history's
    // author column gets and for the same reason: an email is long beside four short figures.
    { className: 'col-author', text: info.issuer || '—', title: info.issuer, clip: true },
    {
      className: 'col-value',
      text: info.principal === null ? '—' : scoreFormat.format(info.principal),
    },
    { className: 'col-value', text: info.rate === null ? '—' : rateFormat.format(info.rate) },
  ]);
}

// The five rows of the current page: their ids at once, out of the list already read, and
// their figures in whatever state each row's own read is in.
function renderLoanPage() {
  const start = loanPage * LOAN_PAGE_SIZE;
  const page = loans.slice(start, start + LOAN_PAGE_SIZE);

  const fragment = document.createDocumentFragment();
  loanRowsPage = [];

  for (const loan of page) {
    const tr = document.createElement('tr');
    tr.append(loanIdCell(loan));
    fillLoanRow(tr, loan);
    loanRowsPage.push({ loan, tr });
    fragment.append(tr);
  }

  // One append rather than one per row, and one clear rather than removeChild in a loop.
  const body = el('loan-rows');
  body.textContent = '';
  body.append(fragment);

  renderLoanPager();
}

// Hidden below one page's worth of loans: "1–3 of 3" beside two dead buttons is noise.
function renderLoanPager() {
  const pager = el('loan-pager');
  if (loans.length <= LOAN_PAGE_SIZE) {
    pager.hidden = true;
    return;
  }

  const start = loanPage * LOAN_PAGE_SIZE;
  const end = Math.min(start + LOAN_PAGE_SIZE, loans.length);
  el('loan-range').textContent = `${start + 1}–${end} of ${loans.length}`;
  el('loan-prev').disabled = loanPage === 0;
  el('loan-next').disabled = end === loans.length;
  pager.hidden = false;
}

// Reads the figures for the rows now on screen, and nothing else.
//
// Not awaited, and deliberately not one after another: five sequential reads would make the
// bottom row wait on the four above it, where the whole point of showing a page at a time is
// that what is on screen arrives as soon as it can. Rows already read fire nothing at all,
// which is what makes paging back instant.
function loadLoanPage() {
  // Captured rather than read inside the handlers: by the time one runs, the column may be
  // showing somebody else, and this read's answer belongs to whoever it was asked for.
  const customerId = selectedId;

  for (const { loan } of loanRowsPage) {
    if (loan.fileId === '' || loanInfo.has(loan.fileId)) continue;
    const { fileId } = loan;
    loanInfo.set(fileId, { state: 'loading' });

    api
      .readLoanInfo(fileId)
      .then((info) => settleLoanRead(customerId, fileId, { state: 'ready', info }))
      .catch((error) =>
        settleLoanRead(customerId, fileId, { state: 'error', message: error?.message ?? '' }),
      );
  }
}

// Where one loan's read lands. Nothing at all happens if the column has moved on to another
// customer — including the cache write, since the cache belongs to the customer that was open
// when the read was fired. For the customer still on screen the result is kept whether or not
// its row is currently visible, so a page turned away from and back to needs no second read.
//
// A failure is one row's line and nothing louder. It is not a reason to blank the section, nor
// to bounce to the sign-in screen the way handleFailure would — the same reasoning as
// loadActions. An expired token is the exception in principle, and the next request the page
// makes produces that bounce anyway.
function settleLoanRead(customerId, fileId, entry) {
  if (customerId !== selectedId) return;
  loanInfo.set(fileId, entry);
  // Every row for this loan, not the first: two rows on the Loans tab can name one file id.
  for (const row of loanRowsPage) {
    if (row.loan.fileId === fileId) fillLoanRow(row.tr, row.loan);
  }
}

// Turning a page reads nothing off the customer's sheet — `loans` already holds the whole
// list, and only the five rows now on screen need a request of their own.
function turnLoanPage(direction) {
  // Guards the state rather than the user: the pager is hidden whenever there is no list to
  // page, so these buttons cannot be reached in that state.
  if (loans === null || loans.length === 0) return;

  const lastPage = Math.ceil(loans.length / LOAN_PAGE_SIZE) - 1;
  const next = Math.min(Math.max(loanPage + direction, 0), lastPage);
  if (next === loanPage) return;

  loanPage = next;
  renderLoanPage();
  loadLoanPage();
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

  // Disabled until the read comes back, because whether this sheet even has a Loans tab is
  // one of the things it answers.
  //
  // The per-loan reads are dropped along with the table: this runs for a Refresh as well as
  // for a new selection, and a Refresh is asked for precisely when the figures may have
  // changed underneath. The page number survives — it describes where you are looking, not
  // what was read — and renderLoans clamps it against the list that comes back.
  hideLoansTable();
  loanInfo.clear();
  el('loans-count').hidden = true;
  loansTabPresent = false;
  el('loan-add').disabled = true;
  setLoansStatus('Loading…');

  try {
    const { score, history, loans: loanList } = await api.readSheetData(spreadsheetId);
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

    renderLoans(loanList);
  } catch (error) {
    if (spreadsheetId !== selectedId) return;
    scoreNode.textContent = '—';
    setHistoryStatus('The history could not be read.');
    // Left disabled: a loan raised now could not be recorded either.
    setLoansStatus('The loans could not be read.');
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

  // See requestLoan: one confirmation on screen at a time.
  cancelLoan();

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

function setAddLoanStatus(message) {
  const status = el('add-loan-status');
  status.textContent = message ?? '';
  status.hidden = message === null;
}

// The loan counterparts of cancelEntry and resetEntry, and split for the same reason:
// cancelling a confirmation leaves the figures in place to be adjusted, where a written
// loan or a different customer taking over the column should not.
function cancelLoan() {
  pendingLoan = null;
  el('loan-confirm').hidden = true;
  setAddLoanStatus(null);
}

// Deliberately leaves the Add button and loansTabPresent alone: those describe the sheet
// that is open, not the form, and the read is what owns them. Disabling here would strand
// the button after a failed write that says "try again".
function resetLoan() {
  cancelLoan();
  el('loan-principal').value = '';
  el('loan-rate').value = '';
}

// Validate, then ask — the same funnel requestEntry is, and nothing is written here either.
function requestLoan(principal, rate) {
  clearError();

  if (!Number.isFinite(principal) || principal <= 0) {
    setAddLoanStatus('Enter a principal amount greater than zero.');
    return;
  }
  // Zero is allowed: an interest-free loan is still a loan. Negative is not — money owed
  // the other way is a deposit, which will get a folder of its own.
  if (!Number.isFinite(rate) || rate < 0) {
    setAddLoanStatus('Enter an interest rate of zero or more.');
    return;
  }
  // As in requestEntry, this guards the state rather than the user: the form only exists
  // inside the detail pane.
  if (selectedId === null) return;
  // Whereas this one does guard the user, if only against a browser that submits a form
  // whose default button is disabled. Creating the loan sheet would succeed and then have
  // nowhere to be recorded.
  if (!loansTabPresent) {
    setAddLoanStatus('This sheet has no Loans tab yet, so loans cannot be added to it.');
    return;
  }

  // One confirmation on screen at a time. An entry waiting to be accepted has nothing to do
  // with the loan now being raised, and two panels asking "are you sure" is not a state
  // worth having.
  cancelEntry();

  pendingLoan = { spreadsheetId: selectedId, customerName: selectedName, principal, rate };
  el('loan-confirm-text').textContent =
    `Add a loan of ${scoreFormat.format(principal)} at ${scoreFormat.format(rate)}% ` +
    `to ${selectedName}?`;
  setAddLoanStatus(null);
  el('loan-confirm').hidden = false;
  el('loan-confirm-add').focus();
}

// Three writes, and the order is the load-bearing part — see the comment above the second
// one. Only the first of them can be retried by pressing the button again.
async function confirmLoan() {
  if (pendingLoan === null) return;
  // As in confirmEntry: showDetail already clears this when the column changes, and writing
  // a loan against the wrong person is bad enough to be worth checking twice.
  if (pendingLoan.spreadsheetId !== selectedId) {
    cancelLoan();
    return;
  }

  const { spreadsheetId, customerName, principal, rate } = pendingLoan;
  const add = el('loan-confirm-add');
  const cancel = el('loan-confirm-cancel');

  clearError();
  add.disabled = true;
  cancel.disabled = true;
  setAddLoanStatus('Creating the loan sheet…');

  // Minted here rather than inside api.js: the same string has to go into the file's name,
  // into the customer's Loans tab and into both failure messages below, and reading it back
  // off the created file would be trusting Drive to hand back what it was given.
  const loanId = newId('L');
  let created;

  try {
    created = await api.createLoanFromTemplate(loanId);
  } catch (error) {
    // Nothing exists yet, so this is the one step that can simply be pressed again. The
    // confirmation stays up for exactly that reason.
    setAddLoanStatus(null);
    handleFailure(error);
    return;
  } finally {
    add.disabled = false;
    cancel.disabled = false;
  }

  // A file exists from here on, so the confirmation comes down whatever happens next:
  // pressing "Add loan" again would write a second loan, not retry this one.
  resetLoan();
  setAddLoanStatus(`Recording loan ${loanId}…`);

  // Recorded on the customer's sheet before the figures are written into the loan's own,
  // because that is the order whose halfway states are useful. Stopped here, what is left is
  // an empty spreadsheet nobody has been told about, which can be deleted and the whole
  // thing retried. Stopped after, the loan is already in the list below, one click away from
  // being finished by hand. The other order leaves a filled-in loan sheet that nothing
  // points at, and re-linking that means copying a file id out of a URL.
  //
  // Both failures report through showError rather than handleFailure, so that the id of a
  // half-written loan survives on screen. The cost is losing the bounce to the sign-in
  // screen on an expired token, which the next request produces anyway.
  try {
    await api.linkLoan(spreadsheetId, { loanId, fileId: created.id });
  } catch (error) {
    setAddLoanStatus(null);
    showError(
      `Loan ${loanId} was created in the Loans folder but could not be recorded on ` +
        `${customerName}'s Loans tab, so nothing was written into it either. Delete it ` +
        `there and try again. (${error.message})`,
    );
    return;
  }

  try {
    await api.writeLoanInfo(created.id, {
      // As in confirmEntry: only ever absent if the userinfo call failed, and a loan with a
      // blank issuer is still worth more than a refused one.
      issuer: auth.getEmail() ?? '',
      loanee: customerName,
      principal,
      rate,
    });
  } catch (error) {
    showError(
      `Loan ${loanId} was recorded on ${customerName}'s sheet, but its own details could ` +
        `not be written. Open it from the list below and fill the row in by hand. ` +
        `(${error.message})`,
    );
  }

  setAddLoanStatus(null);
  // Both failure messages above promise the loan is "in the list below", and the list is in
  // the tab's own append order — so the new loan is on its last page, which is not the page
  // the table is showing. This is what makes renderLoans open on it instead.
  loanReveal = loanId;
  // Re-read either way: the loan is on the customer's tab now, so it belongs in the list
  // whether or not its own row was written.
  //
  // Unless the selection moved on over those three round trips — loadSheetData blanks the
  // column before it checks whose data came back, so calling it for a sheet nobody is
  // looking at any more would wipe whatever is now on screen and then bail.
  if (spreadsheetId === selectedId) await loadSheetData(spreadsheetId);
}

function submitNewLoan() {
  const principal = el('loan-principal').value.trim();
  const rate = el('loan-rate').value.trim();
  // An empty number input reads back as '', and Number('') is 0 — which would offer to
  // confirm a loan of nothing at no interest. NaN routes both to the validation messages.
  requestLoan(
    principal === '' ? Number.NaN : Number(principal),
    rate === '' ? Number.NaN : Number(rate),
  );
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

    const created = await api.createCustomerFromTemplate(term);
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
  // Same reasoning as the two forms above: an unhandled submit reloads the page, which here
  // costs a re-auth.
  el('add-loan-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitNewLoan();
  });
  el('loan-confirm-add').addEventListener('click', () => void confirmLoan());
  el('loan-confirm-cancel').addEventListener('click', cancelLoan);
  el('loan-prev').addEventListener('click', () => turnLoanPage(-1));
  el('loan-next').addEventListener('click', () => turnLoanPage(1));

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
