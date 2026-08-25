// Development overrides — a template. Copy this file to `config.local.js` and fill in
// the identifiers of a Customers folder of your own, so that testing does not create
// sheets and write history rows in the production folder.
//
//   cp config.local.example.js config.local.js
//
// `config.local.js` is gitignored; this example is not. It is read only when the page is
// served from a loopback host, so the deployed site never asks for it. Without a copy, a
// local run talks to production.
//
// Values left blank are reported by the "Not configured" screen, which lists exactly
// which ones are still missing — so a fresh copy says what it needs rather than falling
// back to the production folder behind your back.
//
// The shape mirrors `config.js`: keys go inside a CUSTOMERS block, and only these three
// can be set. Any other key — most likely a misspelling of one of them, or a file still
// written flat from before the CUSTOMERS block existed — makes the whole file be refused,
// on the grounds that a half-applied override mixes the two folders. In particular there
// is no CLIENT_ID here: http://localhost:8000 is already an authorised origin on the
// production OAuth client. See README, "Running locally".

export const OVERRIDES = {
  CUSTOMERS: {
    // Your own "Customers" folder.
    // drive.google.com/drive/folders/<FOLDER_ID>
    FOLDER_ID: '',

    // docs.google.com/spreadsheets/d/<TEMPLATE_ID>/edit — a copy of the production
    // customer template, inside the folder above.
    TEMPLATE_ID: '',

    // The predefined credit actions spreadsheet for this folder.
    CREDIT_ACTIONS_ID: '',
  },
};
