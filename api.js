// Drive and Sheets REST calls, plus normalised errors.

import { CONFIG } from './config.js';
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

// The authorisation gate: can this account see the configured folder at all?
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
    `${DRIVE}/files/${encodeURIComponent(CONFIG.FOLDER_ID)}?${params}`,
  );

  if (folder.mimeType !== FOLDER_MIME) {
    throw new ApiError('not-folder', 'The configured FOLDER_ID does not point at a Drive folder.');
  }
  return folder;
}

// Every spreadsheet in the folder, template excluded, sorted by name. Fetched once
// when the app opens; the search box filters the result client-side (see
// filterByName in app.js for why the filtering does not happen in the query).
export async function listSpreadsheets() {
  const query = [
    `'${CONFIG.FOLDER_ID}' in parents`,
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

  return files.filter((file) => file.id !== CONFIG.TEMPLATE_ID).sort(compareByName);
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
  params.append('ranges', CONFIG.SCORE_CELL);
  params.append('ranges', CONFIG.HISTORY_RANGE);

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
    .map(([date, comment, value]) => ({
      // A number is a real date cell. Anything else is text somebody typed, which is
      // kept verbatim and shown as-is, because it cannot be ordered.
      date: typeof date === 'number' ? date : null,
      dateText: typeof date === 'number' ? '' : String(date ?? ''),
      comment: String(comment ?? ''),
      value: typeof value === 'number' ? value : null,
    }))
    .filter(
      (row) =>
        row.date !== null || row.dateText !== '' || row.comment !== '' || row.value !== null,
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

export async function createFromTemplate(name) {
  const params = new URLSearchParams({
    fields: 'id,name,webViewLink',
    supportsAllDrives: 'true',
  });
  return apiFetch(`${DRIVE}/files/${encodeURIComponent(CONFIG.TEMPLATE_ID)}/copy?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [CONFIG.FOLDER_ID] }),
  });
}
