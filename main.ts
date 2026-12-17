// Bulk IBAN checksum validator.
//
// Reads the single input file in MAKEFUN_INPUT_DIR (fallback /input) and
// writes one answer line per input line to MAKEFUN_OUTPUT_DIR (fallback
// /output), under the same name with a .out extension.
//
// Per line: spaces (U+0020 only) are stripped and a-z is upper-cased.
// If the first two remaining characters are not both A-Z the answer is
// "XX INVALID". Otherwise, with CC those two letters, the line is VALID
// iff its length is 15..34, it matches CC + 2 check digits + [A-Z0-9]+,
// and the ISO 13616 mod-97 checksum (first 4 characters moved to the
// end, A-Z mapped to 10-35) equals 1. The answer is "<CC> VALID" or
// "<CC> INVALID". Empty and spaces-only lines answer "XX INVALID"; a
// trailing LF does not start a new line. Non-ASCII bytes are never
// letters or digits here, so they make a line invalid (and XX when they
// appear among the first two characters).
//
// Speed notes: one pass over the input Buffer, no regex, no per-line
// string work. A 256-entry table classifies each byte. The checksum is
// accumulated over characters 5..end as they stream by; the first four
// characters are folded in at the end of the line, which is exactly the
// rearrangement the checksum requires. Answers are written as raw bytes
// into a preallocated Buffer.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

// Byte classification table:
//   0..9   -> digit, value is the digit
//   10..35 -> letter A-Z or a-z, value is the checksum value
//   -1     -> any other byte (punctuation, non-ASCII, controls)
//   -2     -> LF, end of line
//   -3     -> space, stripped
const table = new Int8Array(256).fill(-1);
for (let d = 0; d <= 9; d++) table[48 + d] = d;
for (let c = 0; c < 26; c++) {
  table[65 + c] = 10 + c; // A-Z
  table[97 + c] = 10 + c; // a-z
}
table[10] = -2;
table[32] = -3;

const entries = readdirSync(inputDir, { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name)
  .sort();
if (entries.length === 0) process.exit(0);
const name = entries[0];
const buf = readFileSync(join(inputDir, name));
const n = buf.length;

// Output buffer, grown on demand (a line of answers is at most 11 bytes,
// and typical input lines are longer than their answers).
let out = Buffer.allocUnsafe(n + (n >> 1) + 64);
let o = 0;

function ensureRoom() {
  if (o + 11 > out.length) {
    const bigger = Buffer.allocUnsafe(out.length * 2 + 64);
    out.copy(bigger, 0, 0, o);
    out = bigger;
  }
}

// Write "<cc0><cc1> INVALID\n" (cc bytes are ASCII codes).
function emitInvalid(cc0, cc1) {
  ensureRoom();
  out[o] = cc0;
  out[o + 1] = cc1;
  out[o + 2] = 32; // space
  out[o + 3] = 73; // I
  out[o + 4] = 78; // N
  out[o + 5] = 86; // V
  out[o + 6] = 65; // A
  out[o + 7] = 76; // L
  out[o + 8] = 73; // I
  out[o + 9] = 68; // D
  out[o + 10] = 10; // LF
  o += 11;
}

// Write "<cc0><cc1> VALID\n".
function emitValid(cc0, cc1) {
  ensureRoom();
  out[o] = cc0;
  out[o + 1] = cc1;
  out[o + 2] = 32; // space
  out[o + 3] = 86; // V
  out[o + 4] = 65; // A
  out[o + 5] = 76; // L
  out[o + 6] = 73; // I
  out[o + 7] = 68; // D
  out[o + 8] = 10; // LF
  o += 9;
}

const X = 88; // 'X'

// Per-line state. pos counts non-space characters seen so far. h0..h3 are
// the checksum values of the first four characters; cc0/cc1 are the
// upper-cased first two letters as byte codes. rem is the running mod-97
// accumulator over characters 5..end (kept unreduced while it is safely
// below 2^53, reduced only when it grows past 9e13).
let pos = 0;
let cc0 = X;
let cc1 = X;
let h0 = 0;
let h1 = 0;
let h2 = 0;
let h3 = 0;
let rem = 0;

function resetLine() {
  pos = 0;
  cc0 = X;
  cc1 = X;
  rem = 0;
}

// Decide a line that ended cleanly (LF or EOF) with no bad character.
function finishLine() {
  if (pos < 2) {
    // Empty, spaces only, or a single letter: no country code.
    emitInvalid(X, X);
  } else if (pos < 15) {
    emitInvalid(cc0, cc1);
  } else {
    // Fold in the first four characters after the tail: they expand to
    // exactly 6 decimal digits (letter, letter, digit, digit).
    const head = (h0 * 100 + h1) * 100 + h2 * 10 + h3;
    if (((rem % 97) * 1000000 + head) % 97 === 1) emitValid(cc0, cc1);
    else emitInvalid(cc0, cc1);
  }
  resetLine();
}

let i = 0;
let done = false;
while (i < n && !done) {
  const b = buf[i];
  const v = table[b];

  if (v >= 0) {
    // Digit or letter.
    if (pos >= 4) {
      if (pos === 34) {
        // A 35th character: too long whatever follows. Skip the line.
        emitInvalid(cc0, cc1);
        const nl = buf.indexOf(10, i);
        if (nl === -1) done = true;
        else i = nl;
        resetLine();
      } else {
        // Letters expand to two decimal digits, digits to one. Before
        // this step rem <= 9e13, so afterwards rem <= 9e13 * 100 + 35,
        // still below 2^53 and therefore exact; reducing only past 9e13
        // keeps the costly modulo rare without losing precision.
        rem = v < 10 ? rem * 10 + v : rem * 100 + v;
        if (rem > 9e13) rem %= 97;
        pos++;
      }
    } else if (pos < 2) {
      if (v < 10) {
        // A digit among the first two characters: no country code.
        emitInvalid(X, X);
        const nl = buf.indexOf(10, i);
        if (nl === -1) done = true;
        else i = nl;
        resetLine();
      } else {
        if (pos === 0) {
          cc0 = b >= 97 ? b - 32 : b;
          h0 = v;
        } else {
          cc1 = b >= 97 ? b - 32 : b;
          h1 = v;
        }
        pos++;
      }
    } else {
      // Positions 2 and 3 must be the check digits.
      if (v >= 10) {
        emitInvalid(cc0, cc1);
        const nl = buf.indexOf(10, i);
        if (nl === -1) done = true;
        else i = nl;
        resetLine();
      } else {
        if (pos === 2) h2 = v;
        else h3 = v;
        pos++;
      }
    }
    i++;
  } else if (v === -3) {
    i++; // space: stripped
  } else if (v === -2) {
    finishLine();
    i++;
  } else {
    // Any other byte. In the first two positions it means XX; later the
    // country code is already known. Either way the line is invalid and
    // the rest of it can be skipped in one native search.
    if (pos < 2) emitInvalid(X, X);
    else emitInvalid(cc0, cc1);
    const nl = buf.indexOf(10, i);
    if (nl === -1) done = true;
    else i = nl + 1;
    resetLine();
  }
}

// A final line without a trailing LF still gets its answer. (The tests
// end every line with LF, and that LF starts no further line.)
if (!done && n > 0 && buf[n - 1] !== 10) finishLine();

mkdirSync(outputDir, { recursive: true });
const dot = name.lastIndexOf('.');
const outName = (dot > 0 ? name.slice(0, dot) : name) + '.out';
writeFileSync(join(outputDir, outName), out.subarray(0, o));
