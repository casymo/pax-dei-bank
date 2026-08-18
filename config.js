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

  // Cell holding the credit score, i.e. the SUM formula over the value column.
  // Unqualified (no "Tab!" prefix) means the first tab.
  SCORE_CELL: 'A1',
};

// Returns the names of any config entries that are still blank, so the app can say
// so plainly instead of firing a request that is guaranteed to fail.
export function missingConfigKeys() {
  return Object.entries(CONFIG)
    .filter(([, value]) => typeof value !== 'string' || value.trim() === '')
    .map(([key]) => key);
}
