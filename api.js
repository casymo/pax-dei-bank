// Drive and Sheets REST calls, plus normalised errors.

import { CUSTOMERS, LOANS } from './config.js';
import { getToken, refreshToken } from './auth.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const SHEETS = 'https://sheets.googleapis.com/v4';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SPREADSHEET_MIME = 'application/vnd.google-apps.spreadsheet';

export class ApiError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
  }
}

function classify(status, detail) {
  switch (true) {
    case status === 401:
      return new ApiError('expired', 'Your session expired. Please sign in again.', status);
    case status === 403:
      return new ApiError(
        'forbidden',
        detail || 'Google refused the request. This is usually a permission or quota problem.',
        status,
      );
    case status === 404:
      return new ApiError('not-found', detail || 'Not found, or you do not have access.', status);
    case status === 429 || status >= 500:
      return new ApiError('transient', 'Google is rate-limiting or unavailable. Try again shortly.', status);
    default:
      return new ApiError('unknown', detail || `Request failed with status ${status}.`, status);
  }
}

async function apiFetch(url, options = {}, alreadyRetried = false) {
  const token = getToken();
  if (!token) throw new ApiError('unauthenticated', 'Not signed in.');

  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) },
  });

  if (response.ok) {
    return response.status === 204 ? null : response.json();
  }

  // An expired token is the common case after ~1 hour idle. Try a silent re-grant
  // once; if that fails, surface it so the UI can ask for a fresh sign-in.
  if (response.status === 401 && !alreadyRetried) {
    try {
      await refreshToken();
    } catch {
      throw classify(401);
    }
    return apiFetch(url, options, true);
  }

  const body = await response.json().catch(() => null);
  throw classify(response.status, body?.error?.message);
}

// The authorisation gate: can this account see the Customers folder at all?
//
// Drive answers 404 both for "does not exist" and for "exists but you have no
// access" — that is deliberate information hiding on Google's part, so the two
// cannot be told apart here. Callers must phrase the denial to cover both.
export async function probeFolder() {
  const params = new URLSearchParams({
    fields: 'id,name,mimeType',
    supportsAllDrives: 'true',
  });
  const folder = await apiFetch(
    `${DRIVE}/files/${encodeURIComponent(CUSTOMERS.FOLDER_ID)}?${params}`,
  );

  if (folder.mimeType !== FOLDER_MIME) {
    throw new ApiError(
      'not-folder',
      'The configured CUSTOMERS.FOLDER_ID does not point at a Drive folder.',
    );
  }
  return folder;
}

// Every customer sheet in the Customers folder, the two machinery sheets excluded, sorted
// by name. Fetched once when the app opens; the search box filters the result client-side
// (see filterByName in app.js for why the filtering does not happen in the query).
//
// `in parents` matches direct children only, so FOLDER_ID has to name the Customers
// folder itself — pointed at the folder above it, this comes back empty.
export async function listSpreadsheets() {
  const query = [
    `'${CUSTOMERS.FOLDER_ID}' in parents`,
    `mimeType='${SPREADSHEET_MIME}'`,
    'trashed=false',
  ].join(' and ');

  const files = [];
  let pageToken;

  do {
    const params = new URLSearchParams({
      q: query,
      fields: 'nextPageToken,files(id,name,webViewLink)',
      orderBy: 'name',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const page = await apiFetch(`${DRIVE}/files?${params}`);
    files.push(...(page.files ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);

  // The customer template and the credit actions sheet are machinery, not somebody's
  // account, so neither belongs in the list — even though both are ordinary spreadsheets
  // in the folder. Matched by ID, so renaming either in Drive changes nothing here.
  const hidden = new Set([CUSTOMERS.TEMPLATE_ID, CUSTOMERS.CREDIT_ACTIONS_ID]);
  return files.filter((file) => !hidden.has(file.id)).sort(compareByName);
}

// The list order, exported so a locally created sheet can be inserted in the right
// place without a second listing — and so there is only one definition of "sorted".
//
// orderBy=name in the query above keeps the page order stable across nextPageToken
// paging, but Drive sorts case-sensitively, so "alice" would land after "Zoe".
// Sorting here folds case together, and numeric puts "Sheet 10" after "Sheet 9"
// rather than straight after "Sheet 1".
export function compareByName(a, b) {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

// One batchGet, unpacked into the three things a detail view is made of: the credit score,
// the entry history behind it, and the customer's loans.
//
// UNFORMATTED_VALUE serves all three, which is why they can share a request at all. The
// default FORMATTED_VALUE hands back Sheets' own rendering — "1,240" for the score, and
// a locale-formatted string for a date, whose field order cannot be recovered without
// guessing. Unformatted, the score is a number and a date cell is a Sheets serial
// number, which sorts exactly. app.js formats both for display.
//
// batchGet returns valueRanges in the order the ranges were given, omitting `values`
// for a range that holds nothing.
async function readRanges(spreadsheetId, ranges) {
  const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  for (const range of ranges) params.append('ranges', range);

  const data = await apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchGet?${params}`,
  );
  const [scoreRange, historyRange, loansRange] = data.valueRanges ?? [];

  // null covers an empty cell and a formula error alike — Sheets returns "#REF!" as a
  // string, which must not be mistaken for a score.
  const rawScore = scoreRange?.values?.[0]?.[0];

  return {
    score: typeof rawScore === 'number' ? rawScore : null,
    history: toHistory(historyRange?.values ?? []),
    loans: toLoans(loansRange?.values ?? []),
  };
}

// One request when the sheet has a Loans tab, two when it does not.
//
// The customer sheets that predate loans have no such tab, and batchGet refuses the whole
// request over one range it cannot resolve — so asking for the Loans range unconditionally
// would take the score and the history down with it on every one of those sheets. Reading
// again without it is what keeps them working until the tab is added by hand.
//
// Keyed off the status rather than the message text: LOANS_RANGE is the only range here
// that names a tab, so a 400 can only be about that one, and Google's wording is not a
// contract. `loans: null` then means "no Loans tab", which app.js has to tell apart from
// an empty [] — one is a sheet to go and fix, the other a customer with no loans yet.
export async function readSheetData(spreadsheetId) {
  const ranges = [CUSTOMERS.SCORE_CELL, CUSTOMERS.HISTORY_RANGE, CUSTOMERS.LOANS_RANGE];
  try {
    return await readRanges(spreadsheetId, ranges);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 400) throw error;
    const data = await readRanges(spreadsheetId, ranges.slice(0, 2));
    return { ...data, loans: null };
  }
}

// Sheets omits trailing empty rows entirely, returns [] for a blank row in the middle,
// and returns a short array when a row's trailing cells are empty — so every field here
// is optional, and a row can turn out to be nothing at all.
function toHistory(rows) {
  return rows
    .map(([date, author, comment, value]) => ({
      // A number is a real date cell. Anything else is text somebody typed, which is
      // kept verbatim and shown as-is, because it cannot be ordered.
      date: typeof date === 'number' ? date : null,
      dateText: typeof date === 'number' ? '' : String(date ?? ''),
      author: String(author ?? ''),
      comment: String(comment ?? ''),
      value: typeof value === 'number' ? value : null,
    }))
    .filter(
      (row) =>
        row.date !== null ||
        row.dateText !== '' ||
        row.author !== '' ||
        row.comment !== '' ||
        row.value !== null,
    )
    .sort(compareByDateDesc);
}

// The loans on a customer's Loans tab: the id, and the file id that makes it a link.
//
// Every field optional for the same reasons as in toHistory — Sheets omits trailing empty
// rows, hands back [] for a blank row in the middle, and shortens a row whose trailing
// cells are empty. A row with no id is nothing at all; a row with an id but no file id was
// typed by hand, and app.js shows it as text rather than as a link to nowhere.
//
// Deliberately not sorted. The tab is only ever appended to, so its own order is already
// chronological, and with no date column there is nothing else to order by — leaving it
// alone means the list in the app and the rows in the sheet read the same way.
function toLoans(rows) {
  return rows
    .map(([id, fileId]) => ({
      id: String(id ?? '').trim(),
      fileId: String(fileId ?? '').trim(),
    }))
    .filter((loan) => loan.id !== '');
}

// Newest first. A row whose date cell is not a real date has nothing to order by, so it
// sinks to the end; Array#sort is stable, so those keep the sheet's own order among
// themselves.
export function compareByDateDesc(a, b) {
  if (a.date === null) return b.date === null ? 0 : 1;
  if (b.date === null) return -1;
  return b.date - a.date;
}

// The predefined credit actions behind the buttons in the detail view, in sheet order —
// that order is what decides button order, so it is deliberately not re-sorted here.
//
// UNFORMATTED_VALUE for the same reason readSheetData needs it: the value has to come
// back as a number. Formatted, "-2" would be a string and every action would look like
// the "somebody typed it as text" case below.
export async function readCreditActions() {
  const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  const data = await apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(CUSTOMERS.CREDIT_ACTIONS_ID)}/values/` +
      `${encodeURIComponent(CUSTOMERS.CREDIT_ACTIONS_RANGE)}?${params}`,
  );

  return (data.values ?? [])
    .map(([label, comment, value]) => {
      const name = String(label ?? '').trim();
      return {
        label: name,
        // An action with no comment of its own writes its label instead, which is better
        // than an entry whose comment column is blank.
        comment: String(comment ?? '').trim() || name,
        value,
      };
    })
    // A blank row, or one whose value was typed as text, could only ever render as a
    // button that cannot produce a valid entry.
    .filter((action) => action.label !== '' && typeof action.value === 'number');
}

const pad = (part) => String(part).padStart(2, '0');

// A date Sheets parses the same way everywhere, built from local clock parts.
//
// ISO order is the only unambiguous shape: anything with slashes is read day-first or
// month-first depending on the spreadsheet's locale. Local rather than UTC on purpose —
// app.js prints a serial back as a naive wall-clock reading (see formatSerialDate), so
// the cell shows the day the person actually clicked. The cost is that two people in
// different zones stamp differently; stamping UTC would instead shift the clock for
// everyone.
function localDate(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// The same, with a time of day. Written where the *moment* matters — a history entry says
// when it was added, where a loan's issued date is a day and would only pick up a spurious
// 00:00:00 from being given one.
function localTimestamp(now = new Date()) {
  return (
    `${localDate(now)} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
}

// USER_ENTERED parses text the way typing it into the cell would, so a comment starting
// with any of these would become a formula. A leading apostrophe is Sheets' own "this is
// text" marker and is not kept as part of the stored value.
function asText(value) {
  return /^[=+\-@]/.test(value) ? `'${value}` : value;
}

// Appends one row to the history. The score is a SUM over the value column in the sheet
// itself, so it needs no writing — re-reading after this returns it already updated.
export async function appendEntry(spreadsheetId, { author, comment, value }) {
  const params = new URLSearchParams({
    // The timestamp has to land in a real date cell. RAW would store it as text, which
    // toHistory cannot order and so sinks to the bottom of the table.
    valueInputOption: 'USER_ENTERED',
    // OVERWRITE — the default, named here because INSERT_ROWS is the tempting choice and
    // is wrong for this sheet. Inserting shifts the grid, and on an empty history the new
    // row goes in at row 3, so Sheets rewrites the score formula's own range along with
    // it: SUM(D3:D) becomes SUM(D4:D) and stops counting the row that caused it. An
    // inserted row also does not reliably inherit the column's date and number formats.
    //
    // Overwriting cannot clobber anything here: the history range runs open-ended to the
    // bottom of the sheet, so by definition there is nothing below it to lose.
    insertDataOption: 'OVERWRITE',
  });

  return apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/` +
      `${encodeURIComponent(CUSTOMERS.HISTORY_RANGE)}:append?${params}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The value goes over as a JSON number, so it stays numeric and the SUM sees it.
      body: JSON.stringify({
        values: [[localTimestamp(), asText(author), asText(comment), value]],
      }),
    },
  );
}

// Copies a template into the folder it belongs to. There are two templates now, so which
// one is a parameter rather than something the function name has to carry.
async function copyTemplate(templateId, folderId, name) {
  const params = new URLSearchParams({
    fields: 'id,name,webViewLink',
    supportsAllDrives: 'true',
  });
  return apiFetch(`${DRIVE}/files/${encodeURIComponent(templateId)}/copy?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Named explicitly: a copy with no parents lands in the copier's My Drive root, where
    // the listing above would never see it.
    body: JSON.stringify({ name, parents: [folderId] }),
  });
}

export async function createCustomerFromTemplate(name) {
  return copyTemplate(CUSTOMERS.TEMPLATE_ID, CUSTOMERS.FOLDER_ID, name);
}

// The loan sheet's name *is* its id, which is what lets the file be found in Drive by the
// id a customer quotes. Nothing else identifies it, so the id is not written into the sheet
// as well — two copies of the same fact would only give the file a way to disagree with
// itself the first time somebody renames it.
export async function createLoanFromTemplate(loanId) {
  return copyTemplate(LOANS.TEMPLATE_ID, LOANS.FOLDER_ID, loanId);
}

// Records a loan on the customer's Loans tab: the id, and the file id that makes it a link.
// The same append reasoning as appendEntry above, including why it is OVERWRITE — except
// that this tab carries no formula, so only the open-endedness of the range is doing work.
export async function linkLoan(customerSpreadsheetId, { loanId, fileId }) {
  const params = new URLSearchParams({
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'OVERWRITE',
  });

  return apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(customerSpreadsheetId)}/values/` +
      `${encodeURIComponent(CUSTOMERS.LOANS_RANGE)}:append?${params}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [[loanId, fileId]] }),
    },
  );
}

// Fills in the one row a loan sheet has. An update rather than an append: the row is at a
// fixed address, because a loan sheet describes exactly one loan.
//
// USER_ENTERED for the same reason as appendEntry — the issued date has to land in a real
// date cell, and a loanee named "-Alice" has to be stopped from becoming a formula.
//
// The rate arrives as a percent, the way it was typed, and is stored as the fraction Sheets
// expects behind a Percent-formatted cell: 5 in, 0.05 in the cell, "5.00%" on screen. Sent
// as a JSON number, which leaves the column's own format alone — a string like "5%" would
// instead impose one.
export async function writeLoanInfo(spreadsheetId, { issuer, loanee, principal, rate }) {
  const params = new URLSearchParams({ valueInputOption: 'USER_ENTERED' });

  return apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/` +
      `${encodeURIComponent(LOANS.INFO_RANGE)}?${params}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        values: [[localDate(), asText(issuer), asText(loanee), principal, rate / 100]],
      }),
    },
  );
}

// Reads back the one row writeLoanInfo above writes: what a loan actually is, as opposed to
// the id and file id the customer's Loans tab carries.
//
// One request per loan, and there is no way around that — values:batchGet is scoped to a
// single spreadsheet and every loan is a spreadsheet of its own, so it cannot be folded into
// the customer's own read the way the Loans range is. That cost is what app.js paginates
// against, and why it fills the rows in one at a time instead of awaiting the whole page.
//
// UNFORMATTED_VALUE for the same reason readRanges needs it: the issued date has to arrive
// as a Sheets serial that formatSerialDate can print exactly, and the rate as the 0.05 the
// cell holds rather than Sheets' own "5.00%" rendering.
//
// The loanee is read past rather than returned. It is the customer whose page this is shown
// on, so a column repeating their name in every row says nothing — see the Loans section in
// index.html.
export async function readLoanInfo(spreadsheetId) {
  const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  const data = await apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/` +
      `${encodeURIComponent(LOANS.INFO_RANGE)}?${params}`,
  );

  // Every field optional for the same reasons as in toHistory: Sheets shortens a row whose
  // trailing cells are empty, and omits `values` altogether for a row that is blank — a
  // loan sheet created but never filled in, which is a state confirmLoan can leave behind.
  const [issued, issuer, , principal, rate] = data.values?.[0] ?? [];

  return {
    // A number is a real date cell. Anything else is text somebody typed, kept verbatim and
    // shown as-is, exactly as toHistory treats its own date column.
    issued: typeof issued === 'number' ? issued : null,
    issuedText: typeof issued === 'number' ? '' : String(issued ?? ''),
    issuer: String(issuer ?? ''),
    principal: typeof principal === 'number' ? principal : null,
    // The fraction behind the Percent-formatted cell — 0.05, not 5. app.js formats it back.
    rate: typeof rate === 'number' ? rate : null,
  };
}
