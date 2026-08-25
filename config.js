// Configuration for the Pax Dei Bank prototype.
//
// None of these values are secrets. All of them are shipped to the browser and are
// readable by anyone who views the page source. The OAuth client ID is public by
// design; access to the Drive folder and its sheets is controlled by Google Drive
// sharing permissions, not by keeping these identifiers hidden.
//
// The production values live here. A local run can point the Drive identifiers at a
// folder of its own — see "Development overrides" below and `config.local.example.js`.

const PRODUCTION = {
  // OAuth 2.0 Web application client ID (Google Cloud -> Credentials). Not nested under
  // CUSTOMERS: it is the app's identity with Google, not part of any one system.
  CLIENT_ID: '98455654847-52b3brh2cnr91fstnb1uq2hsogsng4c7.apps.googleusercontent.com',

  // The customer sheets and the credit figures kept in them. One block so the config reads
  // the way the Drive folder is laid out — the "Customers" folder holds one spreadsheet per
  // customer, plus the two machinery sheets below.
  //
  // Loans turned out to want a folder of their own rather than more columns in here — see
  // LOANS below. So what stays in this block is credit, plus the one range that links a
  // customer across to their loans.
  CUSTOMERS: {
    // The "Customers" subfolder of the bank folder, holding a spreadsheet per customer.
    // Taken from drive.google.com/drive/folders/<FOLDER_ID>
    FOLDER_ID: '1vRJaeuZjMIJ3R7DpQEYzTjw8UZjEu5nA',

    // The customer template new sheets are copied from, itself inside FOLDER_ID. Taken
    // from docs.google.com/spreadsheets/d/<TEMPLATE_ID>/edit
    TEMPLATE_ID: '18nASXBWkyF-LD7ps-XzHfiXcBN5d_EDFPfmPK2ALyWs',

    // Spreadsheet holding the predefined credit actions, one per button in the detail
    // view. Addressed by ID, so it can live anywhere; putting it inside FOLDER_ID is the
    // obvious choice, and like the template it is then kept out of the customer list.
    CREDIT_ACTIONS_ID: '1bmmsVeYviGg6dPjwxC9XNKzr6TbYskGL1i4Fo0-q8qQ',

    // Rows 2 and down of the credit actions sheet's first tab: label, comment, value. Row
    // 1 is its header. Open-ended for the same reason as HISTORY_RANGE.
    CREDIT_ACTIONS_RANGE: 'A2:C',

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

    // Rows 2 and down of the customer sheet's "Loans" tab: a loan id, and the Drive file id
    // of the loan sheet it names. Row 1 is its header. Also the range a new loan is
    // appended to.
    //
    // The first range here that names its tab, because it is the first thing read from a
    // tab other than the first one — so the "unqualified means the first tab" note on
    // SCORE_CELL above no longer covers everything in this block. The quotes are Sheets'
    // own syntax and are required.
    //
    // The file id is machinery, not duplicated data: it is what turns an id in this list
    // into a link without a Drive lookup per loan.
    LOANS_RANGE: "'Loans'!A2:B",
  },

  // The loan sheets, one spreadsheet per loan, in a "Loans" folder beside "Customers".
  //
  // A loan is its own file rather than more rows in the customer's sheet because it has a
  // life of its own — a repayment history is expected next — and because its id is handed
  // to the customer, who can then be shown that one file and nothing else. What ties the
  // two together is CUSTOMERS.LOANS_RANGE above.
  LOANS: {
    // The "Loans" subfolder of the bank folder, holding a spreadsheet per loan.
    // Taken from drive.google.com/drive/folders/<FOLDER_ID>
    FOLDER_ID: '1e2b_Mg41JBBdP5XH59pkmeuCiIsQFw_L',

    // The loan template new loan sheets are copied from, itself inside FOLDER_ID.
    TEMPLATE_ID: '15l6eBcYiImJSR6DQALofMmbPBqlaNUxsb8yIEdidnc4',

    // Row 2 of a loan sheet's "Information" tab: issued date, issuer, loanee, principal
    // amount, interest rate. A fixed single row, not open-ended like the ranges above — a
    // loan sheet describes exactly one loan, so there is never a second row to read.
    INFO_RANGE: "'Information'!A2:E2",
  },
};

// --- Development overrides ---------------------------------------------------------
//
// So that testing does not create sheets and write history rows in the folder people
// actually use. A gitignored `config.local.js` next to this file may export an
// `OVERRIDES` object naming Customers and Loans folders of your own; copy it from
// `config.local.example.js`. Without one, a local run talks to production.
//
// Only the Drive identifiers can be overridden, and only inside the sections named here.
// CLIENT_ID stays shared — http://localhost:8000 is already an authorised origin on the
// production OAuth client, so a local run needs no client of its own. The ranges and ramp
// bounds describe the templates' layout, which a dev template is a copy of.
//
// Listed per section rather than as one flat list of names, so that a LOANS block cannot
// set CREDIT_ACTIONS_ID and be quietly accepted for it.
const OVERRIDABLE_KEYS = {
  CUSTOMERS: ['FOLDER_ID', 'TEMPLATE_ID', 'CREDIT_ACTIONS_ID'],
  LOANS: ['FOLDER_ID', 'TEMPLATE_ID'],
};

// The only top-level keys a local file may carry. Derived from the allowlist above, which
// is itself written out by hand — so CLIENT_ID cannot become overridable by accident, and
// a third system's block does not become overridable the day it is added to PRODUCTION.
const OVERRIDABLE_SECTIONS = Object.keys(OVERRIDABLE_KEYS);

// Loopback only, and by allowlist rather than "anything that is not the Pages host": an
// origin nobody thought about then falls through to production, which is the direction
// that fails safe. `[::1]` carries its brackets — that is what `hostname` returns for an
// IPv6 host. Reaching the dev server over a LAN address is deliberately not development;
// only the loopback origin is registered with Google, so sign-in cannot succeed there
// anyway.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// A refused file blanks the identifiers rather than silently keeping production's — that
// lands on the "Not configured" screen, which is the app declining to guess which folder
// was meant.
//
// Every section, not just the one the bad key was in: blanking Customers while leaving
// Loans on production is the mixed-folder state this function exists to prevent.
function refuse(reason) {
  console.error(`Pax Dei Bank: ${reason} Ignoring the whole file.`);
  return Object.fromEntries(
    Object.entries(OVERRIDABLE_KEYS).map(([section, keys]) => [
      section,
      Object.fromEntries(keys.map((key) => [key, ''])),
    ]),
  );
}

// Read the local file, or return nothing at all. Awaited at the top level on purpose:
// that blocks every importer of this module until the merge is done, so nobody can read
// CONFIG before the overrides are in it.
//
// Returns the same shape as PRODUCTION — a section name mapping to its overridden keys —
// so the merge below can stay a plain per-section spread.
async function loadLocalOverrides() {
  if (!LOOPBACK_HOSTS.has(location.hostname)) return {};

  let module;
  try {
    module = await import('./config.local.js');
  } catch (error) {
    // The ordinary case is that the file does not exist, which the browser also reports
    // on its own line in the console. Saying so here is what explains that line — and a
    // local config that exists but fails to parse lands here too, where silence would
    // leave you quietly pointed at production.
    console.info('Pax Dei Bank: no usable config.local.js, using production config.', error);
    return {};
  }

  // A key that is not overridable is almost always a misspelling of one that is, a file
  // still written flat from before the CUSTOMERS block existed, or a Loans identifier put
  // in the wrong block. Skipping just the bad key leaves the worst of both folders: a
  // production FOLDER_ID beside a dev TEMPLATE_ID means "create" copies the dev template
  // straight into the production folder. So refuse the file whole, at both levels.
  const sections = Object.entries(module.OVERRIDES ?? {});
  const strayTop = sections
    .map(([key]) => key)
    .filter((key) => !OVERRIDABLE_SECTIONS.includes(key));
  if (strayTop.length > 0) {
    return refuse(
      `config.local.js sets ${strayTop.join(', ')} at the top level, where only ` +
        `${OVERRIDABLE_SECTIONS.join(' and ')} belong. Keys go inside one of those blocks.`,
    );
  }

  const overrides = {};
  const applied = [];
  for (const [section, values] of sections) {
    const allowed = OVERRIDABLE_KEYS[section];
    const rejected = Object.keys(values ?? {}).filter((key) => !allowed.includes(key));
    if (rejected.length > 0) {
      return refuse(
        `config.local.js sets ${section}.${rejected.join(`, ${section}.`)}, which cannot ` +
          `be overridden. Inside ${section}, only ${allowed.join(', ')} can.`,
      );
    }
    overrides[section] = values ?? {};
    applied.push(...Object.keys(values ?? {}).map((key) => `${section}.${key}`));
  }

  // All of the identifiers or none of them. A file that names some and leaves the rest to
  // production is the mixed-folder state again, in its worst form yet: a dev Loans folder
  // beside a production Customers folder means adding a loan writes a row into a real
  // customer's sheet. Setting a key to '' is the way to say "not filled in yet" — that
  // reports on the "Not configured" screen instead of quietly falling through.
  //
  // An OVERRIDES with nothing in it at all stays fine: that is the documented way of
  // keeping a local file around while pointing it at production.
  if (applied.length > 0) {
    const expected = OVERRIDABLE_SECTIONS.flatMap((section) =>
      OVERRIDABLE_KEYS[section].map((key) => `${section}.${key}`),
    );
    const absent = expected.filter((key) => !applied.includes(key));
    if (absent.length > 0) {
      return refuse(
        `config.local.js overrides some identifiers but does not mention ` +
          `${absent.join(', ')}. Leaving those to production mixes the two setups; give ` +
          `them a value, or '' if you have not made one yet.`,
      );
    }
  }

  console.info(
    applied.length > 0
      ? `Pax Dei Bank: config.local.js overrides ${applied.join(', ')}.`
      : 'Pax Dei Bank: config.local.js overrides nothing, using production config.',
  );
  return overrides;
}

// Merged one section at a time. A plain `{ ...PRODUCTION, ...overrides }` would replace
// the whole CUSTOMERS object with the local file's three identifiers and drop the ranges
// and ramp bounds along with it.
const LOCAL = await loadLocalOverrides();

export const CONFIG = {
  ...PRODUCTION,
  CUSTOMERS: { ...PRODUCTION.CUSTOMERS, ...(LOCAL.CUSTOMERS ?? {}) },
  LOANS: { ...PRODUCTION.LOANS, ...(LOCAL.LOANS ?? {}) },
};

// The same objects as CONFIG.CUSTOMERS and CONFIG.LOANS, exported on their own because
// nearly every call site wants something out of one of them — `CUSTOMERS.FOLDER_ID` rather
// than `CONFIG.CUSTOMERS.FOLDER_ID` at a dozen places in api.js.
export const CUSTOMERS = CONFIG.CUSTOMERS;
export const LOANS = CONFIG.LOANS;

// The identifiers that have to be filled in by hand. Listed explicitly rather than
// derived from CONFIG: the check exists to catch "somebody forgot to paste an ID", which
// does not apply to the ramp bounds or any of the ranges — those ship with working
// defaults, and inspecting every entry instead would report them as missing.
const REQUIRED_TOP_LEVEL_KEYS = ['CLIENT_ID'];
const REQUIRED_SECTION_KEYS = {
  CUSTOMERS: ['FOLDER_ID', 'TEMPLATE_ID', 'CREDIT_ACTIONS_ID', 'SCORE_CELL'],
  LOANS: ['FOLDER_ID', 'TEMPLATE_ID'],
};

function isBlank(value) {
  return typeof value !== 'string' || value.trim() === '';
}

// Returns the names of any config entries that are still blank, so the app can say
// so plainly instead of firing a request that is guaranteed to fail. A copied but
// unfilled config.local.js reports here too, which is what makes blank overrides safe to
// pass straight through.
//
// Dotted, because "FOLDER_ID" alone no longer says where to go and edit it.
export function missingConfigKeys() {
  return [
    ...REQUIRED_TOP_LEVEL_KEYS.filter((key) => isBlank(CONFIG[key])),
    ...Object.entries(REQUIRED_SECTION_KEYS).flatMap(([section, keys]) =>
      keys.filter((key) => isBlank(CONFIG[section][key])).map((key) => `${section}.${key}`),
    ),
  ];
}
