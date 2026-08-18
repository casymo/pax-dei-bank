// Configuration for the Pax Dei Bank prototype.
//
// None of these values are secrets. All of them are shipped to the browser and are
// readable by anyone who views the page source. The OAuth client ID is public by
// design; access to the Drive folder and its sheets is controlled by Google Drive
// sharing permissions, not by keeping these identifiers hidden.

export const CONFIG = {
  // OAuth 2.0 Web application client ID (Google Cloud -> Credentials).
  CLIENT_ID: '98455654847-52b3brh2cnr91fstnb1uq2hsogsng4c7.apps.googleusercontent.com',

  // Drive folder that holds the sheets. Taken from
  // drive.google.com/drive/folders/<FOLDER_ID>
  FOLDER_ID: '1Dw7OM9y5TxDj_qJeqg4pJpTcysTXl0zo',

  // Template spreadsheet, itself inside FOLDER_ID. Taken from
  // docs.google.com/spreadsheets/d/<TEMPLATE_ID>/edit
  TEMPLATE_ID: '1COTxRspErgRNbPAumbkSYjA86aSdD6Xsx9wmmO9KfVs',

  // Spreadsheet holding the predefined actions, one per button in the detail view.
  // Addressed by ID, so it can live anywhere; putting it inside FOLDER_ID is the
  // obvious choice, and like the template it is then kept out of the sheet list.
  ACTIONS_ID: '1mJ49RFVv8LWVzDAfstPT89IgPA2O5Qmp8CBgpwSzsuI',

  // Cell holding the credit score, i.e. the SUM formula over the value column.
  // Unqualified (no "Tab!" prefix) means the first tab.
  SCORE_CELL: 'A1',

  // Score values the colour ramp spans. Anything beyond either end clamps to that
  // end's colour. The negative half turns orange at the midpoint before reaching red
  // at MIN.
  SCORE_MIN: -10,
  SCORE_MAX: 10,

  // Rows 3 and down of the first tab: date/time, author, comment, value. Open-ended, so
  // new rows are picked up without a config change. Rows 1-2 hold the score and the
  // sheet's own header row. Also the range new entries are appended to.
  HISTORY_RANGE: 'A3:D',

  // Rows 2 and down of the actions sheet's first tab: label, comment, value. Row 1 is
  // its header. Open-ended for the same reason as HISTORY_RANGE.
  ACTIONS_RANGE: 'A2:C',
};

// The identifiers that have to be filled in by hand. Listed explicitly rather than
// derived from CONFIG: the check exists to catch "somebody forgot to paste an ID", which
// does not apply to the ramp bounds or the history range — those ship with working
// defaults, and inspecting every entry instead would report them as missing.
const REQUIRED_STRING_KEYS = ['CLIENT_ID', 'FOLDER_ID', 'TEMPLATE_ID', 'ACTIONS_ID', 'SCORE_CELL'];

// Returns the names of any config entries that are still blank, so the app can say
// so plainly instead of firing a request that is guaranteed to fail.
export function missingConfigKeys() {
  return REQUIRED_STRING_KEYS.filter(
    (key) => typeof CONFIG[key] !== 'string' || CONFIG[key].trim() === '',
  );
}
