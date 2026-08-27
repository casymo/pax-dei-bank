# Pax Dei Bank

A static page, hosted on GitHub Pages, that lets authorised Google accounts look up
or create a customer's Google Sheet in one shared Drive folder, read that customer's
credit score, add entries to it, and issue loans against it.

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
6. The same view tabulates the customer's loans — id, issued date, issuer, principal and
   rate — five at a time, and can issue another. A loan is a spreadsheet of its own, in a
   `Loans` folder, so each row is a request of its own and they fill in as they arrive. See
   [Loans](#loans).

The app screen is a two-column grid that collapses to a single stacked column below
`52rem`; the other screens (sign-in, no-access, not-configured) stay at the narrower
reading measure.

### Drive layout

```
Bank folder                       shared with the users' group, Editor
├── Customers                     CUSTOMERS.FOLDER_ID
│   ├── Customer Template         CUSTOMERS.TEMPLATE_ID
│   ├── Credit Actions            CUSTOMERS.CREDIT_ACTIONS_ID
│   └── one spreadsheet per customer
└── Loans                         LOANS.FOLDER_ID
    ├── Loan Template             LOANS.TEMPLATE_ID
    └── one spreadsheet per loan
```

One spreadsheet per customer, in a `Customers` subfolder rather than loose in the bank
folder, so that the systems tracked *about* a customer stay separable. Loans were the first
of those to arrive and went a step further, into a folder of their own: a loan has a life
past the moment it is written, and its id is handed to the customer, who can then be shown
that one file and nothing else. Deposits are expected next, the same way.

`CUSTOMERS.FOLDER_ID` has to name `Customers` itself, not the folder above it: the listing
query is `'<FOLDER_ID>' in parents`, which matches **direct children only**. Pointed one
level up it returns an empty list rather than an error.

`LOANS.FOLDER_ID` carries no such constraint, because the Loans folder is **never listed** —
only copied into. Finding a loan by its id would mean a Drive query per loan, so instead
each loan's Drive file id is written next to its id on the customer's Loans tab, and both the
links and the per-loan reads are addressed by that. The trade is that a loan file moved or
deleted in Drive leaves a row pointing at nothing; that used to go undetected, and now shows
as a "could not be read" row once the loan is on the page being shown.

The templates and the actions sheet are ordinary spreadsheets in the same folders, and the
customer list excludes its two by ID — so all three can be renamed or moved in Drive without
a config change. Only `CUSTOMERS.FOLDER_ID` is positional.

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
render less, not to fetch less, since the fetch is one request either way. The loans below
are paged for the opposite reason: there the fetch is one request *per row*, so rendering
fewer rows is what makes it cheaper. See [Loans](#loans).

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

## Loans

A loan is a spreadsheet of its own in the `Loans` folder, copied from `Loan Template`, with
one tab named `Information` holding a single data row:

| | A | B | C | D | E |
|---|---|---|---|---|---|
| 1 | Issued Date | Issuer | Loanee | Principal Amount | Interest Rate |
| 2 | 2026-08-25 | you@example.com | Alice | 1200 | 5.00% |

Only the principal and the rate are asked for. The issued date is today, the issuer is the
signed-in account and the loanee is the open customer — all three are things the page
already knows, and asking would only let them disagree with the truth.

The rate is typed as a percent and stored as the fraction a Percent-formatted cell expects:
`5` in, `0.05` in the cell, `5.00%` on screen. It goes over as a JSON number, which leaves
the column's own format alone — the string `"5%"` would instead impose one.

The customer's sheet gets a second tab, `Loans`, which is what ties the two together:

| | A (Loan ID) | B (File ID) |
|---|---|---|
| 1 | Loan ID | File ID |
| 2 | LG75VZ | `1COTxRspErgRNbPAumbkSY…` |

The id is the part meant for people. The file id is machinery — see [Drive
layout](#drive-layout) for why it is stored rather than looked up. A row typed by hand with
no file id still shows, as plain text rather than as a link to nowhere.

Reading it costs nothing extra: the Loans range joins the score and the history in the same
`values:batchGet`. Customer sheets created before loans existed have no such tab, and
`batchGet` refuses the whole request over one range it cannot resolve — so a 400 makes the
page read again without that range, and the loans section says the tab is missing while the
score and history still work. Adding is disabled there, because the loan sheet would be
created and then have nowhere to be recorded. The fix is to add the tab to that sheet by
hand.

### Showing a loan

The customer's tab is where the ids come from; everything else in the loans table comes out
of each loan's own `Information` row, read by `readLoanInfo`. There is no batching that:
`values:batchGet` is scoped to **one** spreadsheet, and every loan is a spreadsheet of its
own, so **N loans is N requests**. Two consequences shape the section:

- **Five loans per page** (`LOAN_PAGE_SIZE` in `app.js`), oldest first. The order is the
  tab's own append order, left alone for the reason it always was — see `toLoans`. Turning a
  page re-reads nothing off the customer's sheet, and a page already read is shown from
  memory, so paging back costs no requests at all.
- **Rows fill in one at a time.** The five ids and their links come straight out of the list
  already read and are on screen immediately; each row's figures arrive when that row's own
  request answers. Nothing waits for the slowest of the five.

A row that has no figures says so in place of them: `Loading…`, `No file id on the Loans tab`
for a row typed by hand, or `This loan could not be read` — with Google's own wording on the
cell's tooltip — for a file that has been deleted, moved out of reach, or had its
`Information` tab renamed. **One unreadable loan is one row**: it does not blank the section
or disturb its neighbours, the same way a failed actions read does not take the entry form
down with it. A loan whose sheet *was* read but whose row was never written — the state the
third write failing leaves behind — shows an em dash per column rather than four blank cells.

There is no Loanee column. The `Information` tab does carry one, and it is written, but the
table is shown underneath the customer it names — so `readLoanInfo` reads past that cell
rather than returning a column that would be the same name in every row.

The figures are formatted by the page, not the sheet, for the same reason the score and the
history are: the range is read `UNFORMATTED_VALUE`, so the issued date arrives as a Sheets
serial (printed by the same `formatSerialDate` the history uses) and the rate as `0.05`,
which `Intl.NumberFormat`'s `style: 'percent'` turns back into `5.00%`.

Adding a loan jumps the table to the page holding it. In append order a new loan is on the
*last* page, which is not the page you were looking at — and both of `confirmLoan`'s
partial-failure messages promise it is in the list below.

### Loan ids

`L` then five symbols, e.g. `LG75VZ`. The alphabet is Crockford's base-32,
`0123456789ABCDEFGHJKMNPQRSTVWXYZ` — no `I`, `L`, `O` or `U`, so nothing inside an id can be
misread as anything else in it.

The id goes to the customer, which rules out a counter: `L0001` followed by `L0002` says how
much business the bank has written. So it is a **clock reading, scrambled** — but scrambled
in two halves rather than one, because the two audiences want opposite things from it:

```
L G7 5VZ
│ │  └──── the three-second bucket within that day, scrambled over 15 bits
│ └─────── the day it was minted on,                scrambled over 10 bits
└───────── the system: L for a loan, D for a deposit later

  2026-08-27 09:14:03 UTC  ->  LG75VZ
  2026-08-27 09:14:09 UTC  ->  LG75HE
  2026-08-27 11:02:47 UTC  ->  LG7RP8      every loan that day begins LG7
  2026-08-27 16:30:00 UTC  ->  LG7QWV

  2026-08-26 09:14:03 UTC  ->  LP4WPZ      neighbouring days share nothing
  2026-08-28 09:14:03 UTC  ->  LD1MPR
```

The **day stamp** is for the person issuing loans: a day's work reads as one group at a
glance. It is a scramble and not a date, so the customer gets nothing from it — not the date,
and above all not a count. The **tail** separates the loans inside that day. Both halves go
through the same function, at their own width:

```js
x = (n ^ salt) * 0x2545F491      mod 2^width
x = x ^ (x >>> ceil(width / 2))
x = x * 0x27220A95               mod 2^width
```

Every step is a bijection at that width — xor with a constant is invertible, multiplying by
an odd constant is invertible modulo any power of two, and `x ^ (x >>> ceil(width / 2))` is
its own inverse, the half-width shift leaving the top half of the bits untouched to undo the
bottom half with. So **distinct days inside a cycle can never share a stamp, and distinct
buckets inside a day can never share a tail** — two ids that begin alike really were written
on the same day. That is also what lets one be minted without looking up the ids that already
exist, which is why creating a loan is a single Drive request. `Math.imul` is used for the
multiplications because a plain `*` would lose precision past 2^53.

The salts carry the prefix, so the scheme generalises: deposits will mint `D…` ids from the
same code, and a loan and a deposit written in the same second come out looking unrelated
rather than as `LG75VZ` beside `DG75VZ`. The tail's salt carries the **un-wrapped day**
as well — without which the same clock time on two days would give the same tail, and a
recycled stamp would revive a whole id rather than just its first two symbols. The day has to
be folded down into the low bits to survive the mask (`h ^= h >>> 16`): the low bits of a
product depend only on the low bits of its inputs, so a plain shifted-in day disappears.

Consequences worth knowing:

- **UTC, so the day rolls over at midnight UTC** — 01:00 or 02:00 for a European issuer,
  19:00 on the US east coast. West of UTC an evening session straddles two stamps. This is
  not the same boundary as the loan's own issued date, which `api.js` stamps from the local
  clock, so near midnight the two can name different days. Nothing reads a date off the
  stamp, so there is nothing there for them to disagree about.
- **Two loans minted in the same three-second bucket get the same id.** Drive allows
  duplicate names, so that produces two files with one label. It is not corruption — the
  customer's sheet stores the file id, so every link still opens the right sheet — but the id
  stops being unique to a person quoting it. Unreachable in practice: the form has to wait
  out a Drive round trip before it can be filled in again. Left unguarded either way; one
  `files.list` filtered by name before the copy would close it if it ever mattered.
- 32² is 1024 days, or **two years and ten months**, before day stamps start coming round
  again. Past that a stamp can repeat, though the tail behind it will not.
- Twenty-five bits is the price of six characters. For loans on *different* days the odds of
  a clash come to `2⁻¹⁰ × 2⁻¹⁵ = 2⁻²⁵`, exactly what a uniformly random six-character id
  would give — the structure costs nothing, and inside a day it does better than random,
  since distinct buckets are guaranteed distinct. At a couple of loans a day that is roughly
  a one-in-six chance of ever seeing one duplicate label across five years. A four-symbol
  tail at one-second resolution buys back a factor of 32 for one more character, if it ever
  matters.

The loan sheet's **name is its id**, and that is the only place it is recorded. Writing it
into the sheet as well would give the file a way to disagree with itself the first time
somebody renames it.

### Writing a loan

Three requests, and the order is deliberate:

1. Copy `Loan Template` into the Loans folder under the new id.
2. Append the id and the new file's id to the customer's `Loans` tab.
3. Write the row into the new loan sheet.

Only the first can be retried by pressing the button again, so only its failure leaves the
confirmation up; after that the confirmation comes down, because pressing "Add loan" again
would write a *second* loan rather than finish this one.

Linking before filling is what makes the halfway states useful. Stopped after step 1, what
is left is an empty spreadsheet nobody has been told about: delete it and try again. Stopped
after step 2, the loan is already in the list, one click from being completed by hand. The
other order leaves a filled-in loan sheet that nothing points at — and re-linking that means
copying a file id out of a URL. Both failures name the loan id on screen for exactly that
reason.

Issuing a loan requires **Editor** access, the same as adding an entry.

## Files

| File | Responsibility |
|---|---|
| `index.html` | Single page; screens and the two columns' panes are hidden sections |
| `config.js` | The `CUSTOMERS` and `LOANS` blocks — production identifiers, score-colour range, and the sheet ranges; merges local overrides |
| `config.local.example.js` | Template for a developer's own `config.local.js` (gitignored, loopback-only). See [Development config](#development-config) |
| `.gitignore` | Keeps `config.local.js` out of the repo |
| `auth.js` | GIS token client, in-memory token, sign-in/out, silent re-grant |
| `api.js` | Drive and Sheets calls, normalised errors |
| `ids.js` | The public ids the bank hands out — loans now, deposits later. See [Loan ids](#loan-ids) |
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

then paste your own identifiers into it. The shape mirrors `config.js` — the keys go
**inside a `CUSTOMERS` or `LOANS` block**, not at the top level. Until they are filled in the
page shows the "Not configured" screen naming the blank ones (dotted,
`CUSTOMERS.FOLDER_ID`), rather than quietly falling back to production.

A local file has to name **all five** identifiers, even if some are left as `''`. Mentioning
only some of them and leaving the rest to production is the mixed-setup problem below in its
worst form: a dev Loans folder beside a production Customers folder means issuing a loan
writes a row into a real customer's sheet.

`config.local.js` is gitignored — it is one developer's setup, not a secret. `config.js`
keeps the production values, and only the five Drive identifiers can be overridden;
`CLIENT_ID`, `SCORE_CELL`, the ramp bounds and the ranges stay shared. The file is
requested **only when the page is on a loopback host** (`localhost`, `127.0.0.1`, `[::1]`),
so the deployed site never asks for it and cannot 404 on it. That check is an allowlist:
any other origin gets the production config, which is the direction that fails safe.
Reaching your dev server over a LAN address is therefore not development — and sign-in
would fail there anyway, the origin not being registered.

Which config is in force is reported on the console (`Pax Dei Bank: …`) on every local
load. A `config.local.js` naming a key that is not overridable is refused **whole**, and
the page shows "Not configured". That covers a stray top-level key — most often a file
still written flat, from before the blocks existed — a misspelling inside a block, and a
Loans identifier put in the `CUSTOMERS` block. Skipping just the bad key would be worse: a
production `FOLDER_ID` beside a dev `TEMPLATE_ID` means creating a sheet copies the dev
template into the production folder. A refusal blanks *every* section's identifiers, not
just the one at fault, for the same reason.

The dev folder needs the same contents as the production one: a `Customers` subfolder with a
copy of the customer template and a credit actions spreadsheet, and a `Loans` subfolder with
a copy of the loan template. See [Google Cloud setup](#google-cloud-setup) step 5; no new
OAuth client is needed.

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
   lets people add entries from the page. Inside it, two subfolders, **`Customers`** and
   **`Loans`**, which are what `CUSTOMERS.FOLDER_ID` and `LOANS.FOLDER_ID` name — see
   [Drive layout](#drive-layout) for why, and for why the first must be the subfolder's ID
   and not the bank folder's. A subfolder inherits the parent's sharing, so the group does
   not have to be added again.

   **Customer Template** lives inside `Customers`, with two tabs:

   - the first, columns `Date/Time | Author | Comment | Value`, with the `SUM` formula in
     the cell named by `CUSTOMERS.SCORE_CELL` over an open-ended range (`D3:D`) so new rows
     are counted automatically. Format column A as *Date time* and column D as a number, so
     rows typed by hand match what the page writes.
   - a second named exactly **`Loans`**, columns `Loan ID | File ID`, header in row 1.
     **Customer sheets created before loans existed need this tab added by hand** — until it
     is, the page says so and refuses to issue loans against them.

   **Loan Template** lives inside `Loans`: a single tab named exactly **`Information`**,
   columns `Issued Date | Issuer | Loanee | Principal Amount | Interest Rate`, header in
   row 1. Format column A as *Date*, column D as a number or currency, and **column E as a
   percent** — E is what turns the `0.05` the page writes into `5.00%`. Only row 2 is ever
   written; a loan sheet describes one loan.

   **Credit Actions** (`CUSTOMERS.CREDIT_ACTIONS_ID`) is an ordinary spreadsheet, most
   conveniently in the same folder — it is addressed by ID, and both it and the template
   are filtered out of the customer list, also by ID, so either can be renamed freely. Its
   layout is in [Adding entries](#adding-entries). Read access is enough.

   Because the folder is in My Drive rather than a Shared Drive, a sheet created by
   user X is **owned by X** and counts against X's storage quota. That also constrains
   *moving* sheets between folders: Drive can refuse to let you move a file you do not
   own, in which case its owner has to move it.

   A **development folder** is set up exactly the same way: a folder with a `Customers`
   subfolder holding a copy of the customer template and a credit actions spreadsheet, and a
   `Loans` subfolder holding a copy of the loan template, shared with Editor access to
   whoever tests. It needs **no new OAuth client** — `http://localhost:8000` is already an
   authorised origin on the existing one, which is why `CLIENT_ID` is not among the values
   [`config.local.js`](#development-config) can override.
6. **GitHub Pages** — **Settings → Pages → Source: Deploy from a branch**, `main` /
   root. The source cannot be set until the repo has a branch.
