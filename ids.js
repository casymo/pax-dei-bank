// The public identifiers the bank hands out: a letter naming the system, then two symbols
// standing for the day it was minted on and three for the moment within that day.
// "LG75VZ" is a loan, and every other loan written that day also begins "LG7".
//
// Deliberately not a counter. These ids go to customers, and L0001 followed by L0002 tells
// them how much business the bank has written. Deliberately not random either: a scrambled
// clock reading is unique by construction, so minting one needs no lookup against the ids
// that already exist — which is what keeps creating a loan to a single Drive request.
//
// The day stamp is what the person issuing loans reads. Scrambling the whole clock, as this
// file used to, left two loans written minutes apart looking unrelated, so a day's work had
// no shape to it on screen. Splitting the clock in two gives that back without giving the
// customer anything: the stamp is a scramble, not a date, so nothing can be read off it —
// least of all how many loans exist.

// Crockford's alphabet: no I, L, O or U, so nothing inside an id can be misread as
// anything else in it.
//
// L falling outside it is a small bonus — in a loan id an L can only ever be the prefix. D
// does appear in it, so a deposit id may well contain further Ds; that is harmless, since
// the prefix is the first character of a fixed-length string rather than something anyone
// has to parse out.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Five symbols, twenty-five bits, split ten and fifteen. The split is the whole design: the
// first half stays put all day while the second turns over, and because each is scrambled
// on its own, neither can be told anything about from the other.
const STAMP_SYMBOLS = 2;
const TAIL_SYMBOLS = 3;
const STAMP_WIDTH = STAMP_SYMBOLS * 5;
const TAIL_WIDTH = TAIL_SYMBOLS * 5;

// Three seconds to a bucket, so the tail counts 28800 of them across a day. Fifteen bits
// hold 32768, which fits that with room to spare; two-second buckets would need 43200 and
// do not fit. The cost is that two loans minted inside the same bucket come out identical,
// where before it took the same second — and neither gap is reachable through a form that
// has to wait out a Drive round trip before it can be filled in again.
const RESOLUTION = 3;
const SECONDS_PER_DAY = 86400;

// Two symbols hold 1024 days, or two years and ten months, before stamps start coming round
// again. Buying more would cost a third symbol, and the stamp is the half of the id a person
// actually looks at, so it is the half to keep short.
const DAY_MS = 86400000;
const DAY_CYCLE = 2 ** STAMP_WIDTH;

// Counted from 2026 rather than 1970 so the cycle is anchored to this bank's own start.
const EPOCH_DAY = Date.UTC(2026, 0, 1) / DAY_MS;

// Spreads one step's worth of change across the whole half it is given, so that consecutive
// days do not get neighbouring stamps and two loans a minute apart do not share two of their
// three tail symbols.
//
// Every step is a bijection at whatever width it is handed, and that is what makes the ids
// unique without a lookup: xor with a constant is invertible, multiplying by an odd constant
// is invertible modulo any power of two, and x ^ (x >>> ceil(width / 2)) is its own inverse
// — the half-width shift leaves the top half of the bits untouched, which is what there is
// to undo the bottom half with. Math.imul gives the exact low 32 bits of the product, so
// masking leaves n * A mod 2^width and nothing else; plain `*` would lose precision past
// 2^53. The salt is masked on the way in so that everything here is a value in the same
// space rather than a signed 32-bit product — which the multiply would truncate to the same
// thing regardless, and which is exactly the truncation saltFrom below exists to survive.
//
// Bijective is the strong claim and it is worth being clear what it buys: distinct days
// inside a cycle can never share a stamp, and distinct buckets inside a day can never share
// a tail. Two ids that begin alike really were written on the same day.
function scramble(n, salt, width) {
  const mask = (1 << width) - 1;
  let x = Math.imul(n ^ (salt & mask), 0x2545f491) & mask;
  x ^= x >>> Math.ceil(width / 2);
  return Math.imul(x, 0x27220a95) & mask;
}

// Turns whatever a half is to be kept apart by — the prefix, and for the tail the day as
// well — into the salt that does it.
//
// The shift in the middle is load-bearing rather than decoration. The low bits of a product
// only ever depend on the low bits of its inputs, so without something to fold the high bits
// down, masking the salt to fifteen would drop the day out of it entirely: day 0 and day
// 1024 differ only above bit 17, and would come back with the same salt and so the same
// tail — reviving an id whole rather than just its stamp.
function saltFrom(n) {
  let h = Math.imul(n, 0x9e3779b1);
  h ^= h >>> 16;
  return Math.imul(h, 0x85ebca6b);
}

// Least significant symbol first, prepended, so the half reads most-significant-first and is
// always exactly `symbols` long — the loop pads with leading zeros by construction.
function encode(x, symbols) {
  let out = '';
  for (let i = 0; i < symbols; i += 1) {
    out = ALPHABET[x & 31] + out;
    x >>>= 5;
  }
  return out;
}

// `prefix` is the single letter naming the system: 'L' for a loan, 'D' for a deposit when
// those arrive. Both mint from the same clock and never have to coordinate.
//
// UTC throughout, so the day rolls over at the same instant for everyone and two people in
// different zones can never mint the same id at different moments. That is not the same
// boundary as the loan's own issued date, which api.js stamps from the local clock — near
// midnight the two can name different days. Nothing reads a date off the stamp, so there is
// nothing there for them to disagree about.
export function newId(prefix, now = Date.now()) {
  const code = prefix.charCodeAt(0);
  const days = Math.floor(now / DAY_MS) - EPOCH_DAY;
  const bucket = Math.floor((Math.floor(now / 1000) % SECONDS_PER_DAY) / RESOLUTION);

  // Brought into range the long way round: a clock set before the epoch would otherwise
  // give a negative remainder, JS keeping the sign of the dividend rather than the divisor.
  const day = ((days % DAY_CYCLE) + DAY_CYCLE) % DAY_CYCLE;

  // Both salts carry the prefix, which is what keeps the systems apart: without it a loan
  // and a deposit minted in the same second would differ only in their first character —
  // LG75VZ beside DG75VZ, which says out loud that the two were created together.
  //
  // The tail's salt carries the day as well, and the un-wrapped one at that, shifted clear
  // of the character code so the two cannot cancel. Two purposes: the same clock time on
  // two different days gets an unrelated tail rather than the same one, and a stamp that
  // comes round again after DAY_CYCLE days brings a wholly different tail with it, so the
  // repeat is only ever two characters deep.
  const stamp = scramble(day, saltFrom(code), STAMP_WIDTH);
  const tail = scramble(bucket, saltFrom((days << 8) | code), TAIL_WIDTH);

  return `${prefix}${encode(stamp, STAMP_SYMBOLS)}${encode(tail, TAIL_SYMBOLS)}`;
}
