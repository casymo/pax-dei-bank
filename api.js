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

// Every spreadsheet in the folder, template excluded. Searching filters this list
// client-side; see searchByName below for why.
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

  return files.filter((file) => file.id !== CONFIG.TEMPLATE_ID);
}

// Case-insensitive substring match, done here rather than in the Drive query.
//
// Drive's `name contains 'x'` operator only does prefix matching on words, so it
// would not find "bank" when given "ank" — it cannot express "contains" in the
// ordinary sense. Filtering locally is exact and also avoids having to escape
// quotes into the `q` parameter. The cost is fetching the whole folder listing,
// which is fine at prototype scale but would need revisiting for thousands of files.
export async function searchByName(term) {
  const needle = term.trim().toLowerCase();
  if (!needle) return [];
  const files = await listSpreadsheets();
  return files.filter((file) => file.name.toLowerCase().includes(needle));
}

// The credit score, read from the score cell as Sheets itself formats it.
export async function readCreditScore(spreadsheetId) {
  const url =
    `${SHEETS}/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    `/values/${encodeURIComponent(CONFIG.SCORE_CELL)}`;
  const data = await apiFetch(url);
  return data.values?.[0]?.[0] ?? '';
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
