// The public identifiers the bank hands out: a letter naming the system, then six base-32
// symbols derived from the second the id was minted in. "LQ7XM3B" is a loan.
//
// Deliberately not a counter. These ids go to customers, and L0001 followed by L0002 tells
// them how much business the bank has written. Deliberately not random either: a scrambled
// clock reading is unique by construction, so minting one needs no lookup against the ids
// that already exist — which is what keeps creating a loan to a single Drive request.

// Crockford's alphabet: no I, L, O or U, so nothing inside an id can be misread as
// anything else in it.
//
// L falling outside it is a small bonus — in a loan id an L can only ever be the prefix. D
// does appear in it, so a deposit id may well contain further Ds; that is harmless, since
// the prefix is the first character of a fixed-length string rather than something anyone
// has to parse out.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SYMBOLS = 6;

// 32^6 = 2^30, about 1.07 billion, which is 34 years of seconds — so the space runs out in
// 2060 and ids begin repeating there. Six symbols is the smallest width that reaches that
// far at one-second resolution: five would wrap after 388 days.
const SPACE = 32 ** SYMBOLS;
const MASK = SPACE - 1;

// Counted from 2026 rather than 1970 so the whole 34 years is spent on this bank's future
// instead of on decades that are already over.
const EPOCH_SECONDS = Date.UTC(2026, 0, 1) / 1000;

// Spreads one second's worth of change across the whole id, so that two loans written a
// minute apart do not share five of their six symbols.
//
// Every step is a bijection on exactly 30 bits, and that is what makes the ids unique
// without a lookup: xor with a constant is invertible, multiplying by an odd constant is
// invertible modulo any power of two, and x ^ (x >>> 15) is its own inverse at this width.
// Math.imul gives the exact low 32 bits of the product, so masking to 30 leaves n * A
// mod 2^30 and nothing else — plain `*` would lose precision past 2^53.
//
// `salt` is what keeps the systems apart. Without it a loan and a deposit minted in the
// same second would differ only in their prefix — LQ7XM3B beside DQ7XM3B, which says out
// loud that the two were created together.
function scramble(n, salt) {
  let x = Math.imul(n ^ salt, 0x2545f491) & MASK;
  x ^= x >>> 15;
  return Math.imul(x, 0x27220a95) & MASK;
}

// `prefix` is the single letter naming the system: 'L' for a loan, 'D' for a deposit when
// those arrive. Both mint from the same clock and never have to coordinate.
export function newId(prefix, now = Date.now()) {
  const salt = Math.imul(prefix.charCodeAt(0), 0x9e3779b1) & MASK;
  const elapsed = Math.floor(now / 1000) - EPOCH_SECONDS;
  // Brought into range the long way round: a clock set before the epoch would otherwise
  // give a negative remainder, JS keeping the sign of the dividend rather than the divisor.
  let x = scramble(((elapsed % SPACE) + SPACE) % SPACE, salt);

  // Least significant symbol first, prepended, so the id reads most-significant-first and
  // is always exactly SYMBOLS long — the loop pads with leading zeros by construction.
  let symbols = '';
  for (let i = 0; i < SYMBOLS; i += 1) {
    symbols = ALPHABET[x & 31] + symbols;
    x >>>= 5;
  }
  return `${prefix}${symbols}`;
}
