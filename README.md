# Pax Dei Bank

A static page, hosted on GitHub Pages, that lets authorised Google accounts look up
or create a customer's Google Sheet in one shared Drive folder, read that customer's
credit score, and add entries to it.

Live at <https://casymo.github.io/pax-dei-bank/>.

## How it works

There is no backend. Google Identity Services hands the browser a short-lived OAuth
access token, and the page calls the Drive and Sheets REST APIs directly with it.

Worth being explicit about: **the sign-in gate is cosmetic.** Every request uses the
*signed-in user's own* token, so the Drive folder's sharing permissions are the real
security boundary — the UI check only decides what to render. Nothing in `config.js`
is a secret; all of it is readable in page source by design.

Flow:

1. Sign in with Google.
2. The page reads the Customers folder's metadata. If that fails, the account is not
   authorised and only a "no access" message is shown.
3. The folder's customer sheets are listed once, alphabetically. Typing in the input
   filters that list by case-insensitive substring, with no further Drive requests.
4. Clicking a name shows that sheet's credit score and its entry history in the
   right-hand column, with the list still on screen on the left, so you can move between
   sheets without going back and forth. If the filter matches nothing, a button offers to
   copy the template under the typed name.
5. Entries can be added from the detail view, either from a predefined action or as a
   free-form comment and value. See [Adding entries](#adding-entries).

The app screen is a two-column grid that collapses to a single stacked column below
`52rem`; the other screens (sign-in, no-access, not-configured) stay at the narrower
reading measure.

### Drive layout

```
Bank folder                       shared with the users' group, Editor
└── Customers                     CUSTOMERS.FOLDER_ID
    ├── Customer Template         CUSTOMERS.TEMPLATE_ID
    ├── Credit Actions            CUSTOMERS.CREDIT_ACTIONS_ID
    └── one spreadsheet per customer
```

One spreadsheet per customer, in a `Customers` subfolder rather than loose in the bank
folder, so that the systems tracked *about* a customer stay separable — credit is the only
one so far, loans and deposits are expected next.

`CUSTOMERS.FOLDER_ID` has to name `Customers` itself, not the folder above it: the listing
query is `'<FOLDER_ID>' in parents`, which matches **direct children only**. Pointed one
level up it returns an empty list rather than an error.

The template and the actions sheet are ordinary spreadsheets in the same folder, and are
kept out of the customer list by ID — so both can be renamed or moved in Drive without a
config change. Only `FOLDER_ID` is positional.

The credit score is the sum of the value column, computed by a `SUM` formula in the
sheet itself (the cell named by `CUSTOMERS.SCORE_CELL`). The page never writes it —
appending an entry makes the sheet recompute it, and the reload that follows the append is
what shows the new total.

### Score colour

The score is tinted by its value, along a ramp spanning `CUSTOMERS.SCORE_MIN` to
`CUSTOMERS.SCORE_MAX`:
green at the top, the ordinary text colour at zero, and orange at the halfway point
down to red at the bottom. Values outside the range clamp to the end colour.

Zero is the plain text colour rather than white, because white digits are invisible on
the light scheme's near-white background. In light mode that makes the ramp run
near-black → vivid green; in dark mode, off-white → green.

The ramp's end colours are CSS variables (`--score-pos`, `--score-mid`, `--score-neg`,
one set per colour scheme) and the mixing is done by `color-mix` in `styles.css`, with
`app.js` only supplying the position. That is deliberate: the colour then follows an
OS light/dark switch without the score having to be re-read.

This is also why `readSheetData` asks Sheets for `UNFORMATTED_VALUE` — the default
gives Sheets' own rendering (`1,240`), which cannot be turned back into a number without
guessing at the locale's separators. The consequence is that display formatting is the
page's (`Intl.NumberFormat`), not the sheet's, so custom cell formats are not mirrored.

## History

Under the score, the entries it is the sum of: `CUSTOMERS.HISTORY_RANGE` (`A3:D`,
open-ended) — a date/time in column A, the author in B, a comment in C, the value in D.
Everything is
fetched in a single `values:batchGet` alongside the score, and the table scrolls inside a
capped box rather than lengthening the page.

Rows are sorted **newest first, by the date column** rather than by row position. That is
why the range is read unformatted: an unformatted date cell is a Sheets serial number
(days since 1899-12-30), which orders exactly, where `01/08/2026` cannot be ordered
without knowing which field is the month. Two consequences:

- Dates are rendered by `Intl.DateTimeFormat` in the **viewer's** locale, not the sheet's
  — the same trade-off as the score. They are formatted in UTC on purpose: a serial number
  is a naive wall-clock reading, so treating it as UTC and printing it as UTC reproduces
  what the sheet shows, where the browser's zone would shift every entry by its offset.
- A date cell holding *typed text* has nothing to sort by. Those rows keep their text
  verbatim and collect at the bottom of the table.

Every row is rendered — no paging or virtualising. That is fine into the high hundreds; a
sheet with thousands of entries would pause visibly when selected, and the fix then is to
render less, not to fetch less, since the fetch is one request either way.

The "no entries yet" hint is driven by the row count, not by a score of zero, so a sheet
whose entries happen to cancel out is not told it is empty.

## Adding entries

The detail view can append a row. The routine ones come from **predefined credit actions**
kept in their own spreadsheet (`CUSTOMERS.CREDIT_ACTIONS_ID`, "Credit Actions"), one per
row of `CUSTOMERS.CREDIT_ACTIONS_RANGE` (`A2:C`, open-ended, row 1 being its header):

| | A (Label) | B (Comment) | C (Value) |
|---|---|---|---|
| 1 | Label | Comment | Value |
| 2 | Late fee | Repayment overdue | -2 |
| 3 | Repaid | Loan repaid in full | 3 |

Each row becomes a button showing its label and value. Sheet order is button order. A row
with a blank label, or a value that was typed as text rather than as a number, is skipped
— it could only render as a button that cannot produce a valid entry. A row with no
comment of its own writes its label instead. Below the buttons, a comment field and a
value field cover whatever no action fits.

Both paths go through the same confirmation, and nothing is written until it is accepted.
Switching sheets clears a pending confirmation, and the sheet it was raised against is
checked again before the write, so a slow click cannot land on somebody else's account.

The append writes four cells: the timestamp, the signed-in email as author, the comment
and the value. Two details are load-bearing:

- It uses `valueInputOption=USER_ENTERED`, so column A lands in a **real date cell**. With
  `RAW` it would be text, which the history has nothing to sort by and so collects at the
  bottom of the table. The timestamp is written as `YYYY-MM-DD HH:mm:ss` because ISO order
  is the one shape Sheets parses identically in every locale, from **local** clock parts
  because a serial is printed back as a naive wall-clock reading — the row shows the time
  you clicked, at the cost of two people in different zones stamping differently.
- `USER_ENTERED` also parses text the way typing it would, so a comment starting with `=`,
  `+`, `-` or `@` would become a formula. Those get a leading apostrophe, Sheets' own
  "this is text" marker, which is not stored as part of the value.

The append deliberately uses `insertDataOption=OVERWRITE` rather than `INSERT_ROWS`.
Inserting shifts the grid, and on an empty history the row goes in at row 3 — so Sheets
helpfully rewrites the score formula's range along with it, `SUM(D3:D)` becoming
`SUM(D4:D)`, which then excludes the very row that moved it. Inserted rows also do not
reliably inherit the column's date and number formats. Overwriting risks nothing here:
the history range is open-ended to the bottom of the sheet, so there is nothing below it.

The actions are read once per session, not per sheet — "Refresh" above the list re-reads
them, so a changed button set does not need a page reload. Failing to read them is not
fatal: the free-form form still works and a line says the buttons are missing.

Adding requires **Editor** access to the folder. A viewer can sign in and read everything;
their append fails with a permission message and writes nothing.

## Files

| File | Responsibility |
|---|---|
| `index.html` | Single page; screens and the two columns' panes are hidden sections |
| `config.js` | The `CUSTOMERS` block — production identifiers, score-colour range, history and credit-actions ranges; merges local overrides |
| `config.local.example.js` | Template for a developer's own `config.local.js` (gitignored, loopback-only). See [Development config](#development-config) |
| `.gitignore` | Keeps `config.local.js` out of the repo |
| `auth.js` | GIS token client, in-memory token, sign-in/out, silent re-grant |
| `api.js` | Drive and Sheets calls, normalised errors |
| `app.js` | State machine and DOM wiring |
| `.nojekyll` | Stops GitHub Pages running Jekyll over the files |

All asset paths are **relative** (`./app.js`). This is a project site served from
`/pax-dei-bank/`, so a leading slash would resolve against the `pcosel.github.io`
user site instead and 404.

## Running locally

`file://` will not work — Google Identity Services requires a real HTTP origin that
matches a registered one.

```sh
python -m http.server 8000
```

Then open <http://localhost:8000>. Keep the port at 8000; it is registered as an
authorised JavaScript origin.

### Development config

A local run **talks to the production folder** unless you tell it otherwise, so creating a
sheet or adding an entry while testing lands in the folder people actually use. To point it
at a folder of your own:

```sh
cp config.local.example.js config.local.js
```

then paste your own `FOLDER_ID`, `TEMPLATE_ID` and `CREDIT_ACTIONS_ID` into it. The shape
mirrors `config.js` — the keys go **inside a `CUSTOMERS` block**, not at the top level.
Until they are filled in the page shows the "Not configured" screen naming the blank ones
(dotted, `CUSTOMERS.FOLDER_ID`), rather than quietly falling back to production.

`config.local.js` is gitignored — it is one developer's setup, not a secret. `config.js`
keeps the production values, and only those three Drive identifiers can be overridden;
`CLIENT_ID`, `SCORE_CELL`, the ramp bounds and the two ranges stay shared. The file is
requested **only when the page is on a loopback host** (`localhost`, `127.0.0.1`, `[::1]`),
so the deployed site never asks for it and cannot 404 on it. That check is an allowlist:
any other origin gets the production config, which is the direction that fails safe.
Reaching your dev server over a LAN address is therefore not development — and sign-in
would fail there anyway, the origin not being registered.

Which config is in force is reported on the console (`Pax Dei Bank: …`) on every local
load. A `config.local.js` naming a key that is not overridable is refused **whole**, and
the page shows "Not configured". That covers both levels: a stray top-level key — most
often a file still written flat, from before the `CUSTOMERS` block existed — and a
misspelling inside the block. Skipping just the bad key would be worse: a production
`FOLDER_ID` beside a dev `TEMPLATE_ID` means creating a sheet copies the dev template into
the production folder.

The dev folder needs the same contents as the production one: a `Customers` subfolder with
a copy of the customer template and a credit actions spreadsheet inside it. See
[Google Cloud setup](#google-cloud-setup) step 5; no new OAuth client is needed.

## Google Cloud setup

Already done for the current deployment; recorded here so it can be reproduced.

1. **Enable APIs** — Google Drive API and Google Sheets API.
2. **OAuth consent screen** — user type **External**, publishing status **Testing**.
   Every user's Gmail address must be added under **Test users** (max 100); accounts
   not on the list cannot sign in. Users see a "Google hasn't verified this app"
   warning, which is normal for Testing status.
3. **Scopes** (console: **Data Access → Add or remove scopes**, or the older
   **OAuth consent screen → Scopes**). Enable the APIs first or they will not appear
   in the picker.
   - `https://www.googleapis.com/auth/drive` — Drive and Sheets access, reads and writes
     alike, so appending entries needs no additional scope and no re-consent
   - `openid`, `https://www.googleapis.com/auth/userinfo.email` — to display which
     account is signed in

   The broad `drive` scope is required because the app searches a **pre-existing**
   folder and copies a **pre-existing** template. The narrower `drive.file` scope only
   covers files the app itself created, so it cannot do either. Narrowing later means
   `drive.file` plus the Google Picker API.

   Note that `auth/drive` is a Google **restricted** scope. It works in Testing status
   without review, but moving to Production requires verification and possibly a
   third-party security assessment.
4. **OAuth client ID** — type **Web application**. Authorised JavaScript origins:
   `https://pcosel.github.io` and `http://localhost:8000`. Note there is no
   `/pax-dei-bank` path — origins do not carry one. Leave redirect URIs empty; the
   GIS token flow does not use them. No API key is needed.
5. **Drive folders** — a bank folder shared with **Editor** access, ideally to a Google
   Group so user changes never require a code change. Editor rather than Viewer is what
   lets people add entries from the page. Inside it, a subfolder named **`Customers`**,
   which is what `CUSTOMERS.FOLDER_ID` names — see [Drive layout](#drive-layout) for why,
   and for why it must be the subfolder's ID and not the bank folder's. A subfolder
   inherits the parent's sharing, so the group does not have to be added again.

   **Customer Template** lives inside `Customers`: single tab, columns
   `Date/Time | Author | Comment | Value`, with the `SUM` formula in the cell named by
   `CUSTOMERS.SCORE_CELL` over an open-ended range (`D3:D`) so new rows are counted
   automatically. Format column A as *Date time* and column D as a number, so rows typed
   by hand match what the page writes.

   **Credit Actions** (`CUSTOMERS.CREDIT_ACTIONS_ID`) is an ordinary spreadsheet, most
   conveniently in the same folder — it is addressed by ID, and both it and the template
   are filtered out of the customer list, also by ID, so either can be renamed freely. Its
   layout is in [Adding entries](#adding-entries). Read access is enough.

   Because the folder is in My Drive rather than a Shared Drive, a sheet created by
   user X is **owned by X** and counts against X's storage quota. That also constrains
   *moving* sheets between folders: Drive can refuse to let you move a file you do not
   own, in which case its owner has to move it.

   A **development folder** is set up exactly the same way: a folder with a `Customers`
   subfolder holding a copy of the template and a credit actions spreadsheet, shared with
   Editor access to whoever tests. It needs **no new OAuth client** —
   `http://localhost:8000` is already an authorised origin on the existing one, which is
   why `CLIENT_ID` is not among the values
   [`config.local.js`](#development-config) can override.
6. **GitHub Pages** — **Settings → Pages → Source: Deploy from a branch**, `main` /
   root. The source cannot be set until the repo has a branch.
