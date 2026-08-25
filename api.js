// Drive and Sheets REST calls, plus normalised errors.

import { CUSTOMERS } from './config.js';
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

// The credit score and the entry history behind it, in one request.
//
// UNFORMATTED_VALUE serves both, which is why they can share a request at all. The
// default FORMATTED_VALUE hands back Sheets' own rendering — "1,240" for the score, and
// a locale-formatted string for a date, whose field order cannot be recovered without
// guessing. Unformatted, the score is a number and a date cell is a Sheets serial
// number, which sorts exactly. app.js formats both for display.
//
// batchGet returns valueRanges in the order the ranges were given, omitting `values`
// for a range that holds nothing.
export async function readSheetData(spreadsheetId) {
  const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  params.append('ranges', CUSTOMERS.SCORE_CELL);
  params.append('ranges', CUSTOMERS.HISTORY_RANGE);

  const data = await apiFetch(
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchGet?${params}`,
  );
  const [scoreRange, historyRange] = data.valueRanges ?? [];

  // null covers an empty cell and a formula error alike — Sheets returns "#REF!" as a
  // string, which must not be mistaken for a score.
  const rawScore = scoreRange?.values?.[0]?.[0];

  return {
    score: typeof rawScore === 'number' ? rawScore : null,
    history: toHistory(historyRange?.values ?? []),
  };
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

// A timestamp Sheets parses the same way everywhere, built from local clock parts.
//
// ISO order is the only unambiguous shape: anything with slashes is read day-first or
// month-first depending on the spreadsheet's locale. Local rather than UTC on purpose —
// app.js prints a serial back as a naive wall-clock reading (see formatSerialDate), so
// the row shows the time the person actually clicked. The cost is that two people in
// different zones stamp differently; stamping UTC would instead shift the clock for
// everyone.
function localTimestamp(now = new Date()) {
  const pad = (part) => String(part).padStart(2, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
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

export async function createFromTemplate(name) {
  const params = new URLSearchParams({
    fields: 'id,name,webViewLink',
    supportsAllDrives: 'true',
  });
  return apiFetch(`${DRIVE}/files/${encodeURIComponent(CUSTOMERS.TEMPLATE_ID)}/copy?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Named explicitly: a copy with no parents lands in the copier's My Drive root, where
    // the listing above would never see it.
    body: JSON.stringify({ name, parents: [CUSTOMERS.FOLDER_ID] }),
  });
}
