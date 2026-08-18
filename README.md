# Pax Dei Bank

A static page, hosted on GitHub Pages, that lets authorised Google accounts look up
or create a Google Sheet in one shared Drive folder and read that sheet's credit
score.

Live at <https://pcosel.github.io/pax-dei-bank/>.

## How it works

There is no backend. Google Identity Services hands the browser a short-lived OAuth
access token, and the page calls the Drive and Sheets REST APIs directly with it.

Worth being explicit about: **the sign-in gate is cosmetic.** Every request uses the
*signed-in user's own* token, so the Drive folder's sharing permissions are the real
security boundary — the UI check only decides what to render. Nothing in `config.js`
is a secret; all of it is readable in page source by design.

Flow:

1. Sign in with Google.
2. The page reads the configured folder's metadata. If that fails, the account is not
   authorised and only a "no access" message is shown.
3. The folder's spreadsheets are listed once, alphabetically. Typing in the input
   filters that list by case-insensitive substring, with no further Drive requests.
4. Clicking a name shows that sheet's credit score and its entry history in the
   right-hand column, with the list still on screen on the left, so you can move between
   sheets without going back and forth. If the filter matches nothing, a button offers to
   copy the template under the typed name.

The app screen is a two-column grid that collapses to a single stacked column below
`52rem`; the other screens (sign-in, no-access, not-configured) stay at the narrower
reading measure.

The credit score is the sum of the value column, computed by a `SUM` formula in the
sheet itself (the cell named by `SCORE_CELL`). Entries are added in Google Sheets, via
the "Open in Google Sheets" link — the page only reads the score, so a freshly created
sheet always shows `0`.

### Score colour

The score is tinted by its value, along a ramp spanning `SCORE_MIN` to `SCORE_MAX`:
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

Under the score, the entries it is the sum of: `HISTORY_RANGE` (`A3:C`, open-ended) — a
date/time in column A, a comment in B, the value in C. Everything is fetched in a single
`values:batchGet` alongside the score, and the table scrolls inside a capped box rather
than lengthening the page.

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

## Files

| File | Responsibility |
|---|---|
| `index.html` | Single page; screens and the two columns' panes are hidden sections |
| `config.js` | The four identifiers, the score-colour range, the history range |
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
   - `https://www.googleapis.com/auth/drive` — Drive and Sheets access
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
5. **Drive folder** — share with **Editor** access, ideally to a Google Group so user
   changes never require a code change. The template spreadsheet lives inside the
   folder, single tab, with the `SUM` formula in the cell named by `SCORE_CELL` and an
   open-ended range (`C3:C`) so new rows are counted automatically.

   Because the folder is in My Drive rather than a Shared Drive, a sheet created by
   user X is **owned by X** and counts against X's storage quota.
6. **GitHub Pages** — **Settings → Pages → Source: Deploy from a branch**, `main` /
   root. The source cannot be set until the repo has a branch.
