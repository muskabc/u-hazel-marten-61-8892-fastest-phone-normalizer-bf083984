// Fastest Phone Normalizer.
//
// One pass over the input bytes. Each line is read by the seven steps of
// the brief: drop a well-formed extension tail, strip noise, take at most
// one international prefix (+, 00 or 011; ten bare digits starting 2-9 are
// North American), match a calling code from the 46-row table, drop one
// trunk 0 where the table has one, then check the national number's length
// and first digit (Italy keeps a leading 0, +1 must start 2-9).
// Anything else on a line makes that line INVALID, and scanning of the
// line stops there: an INVALID verdict settles the line.
//
// Digits of the current line are kept as values 0-9 in a small reused
// array (only the first 32 are stored; a longer run of digits can never
// have an allowed length, so its count alone settles it). Answers are
// written straight into a growable output buffer, so a valid line costs
// no string allocation at all.

import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

// Calling-code table: [code, has trunk 0, allowed national lengths].
const TABLE = [
  [1, 0, [10]],
  [20, 1, [8, 9, 10]], [27, 1, [9]], [30, 0, [10]], [31, 1, [9]],
  [32, 1, [8, 9]], [33, 1, [9]], [34, 0, [9]], [39, 0, [6, 7, 8, 9, 10, 11]],
  [40, 1, [9]], [41, 1, [9]], [44, 1, [9, 10]], [45, 0, [8]],
  [46, 1, [7, 8, 9]], [47, 0, [8]], [48, 0, [9]], [49, 1, [6, 7, 8, 9, 10, 11]],
  [51, 1, [8, 9]], [52, 0, [10]], [55, 1, [10, 11]], [56, 0, [9]],
  [60, 1, [8, 9, 10]], [61, 1, [9]], [64, 1, [8, 9, 10]], [65, 0, [8]],
  [66, 1, [8, 9]], [81, 1, [9, 10]], [82, 1, [8, 9, 10]], [84, 1, [9, 10]],
  [86, 1, [10, 11]], [90, 1, [10]], [91, 1, [10]], [92, 1, [9, 10]],
  [94, 1, [9]],
  [212, 1, [9]], [234, 1, [8, 10]], [254, 1, [9]], [351, 0, [9]],
  [353, 1, [7, 8, 9]], [380, 1, [9]], [420, 0, [9]], [852, 0, [8]],
  [886, 1, [8, 9]], [966, 1, [9]], [971, 1, [8, 9]], [972, 1, [8, 9]],
];

// Packed row info, indexed by the two- or three-digit code value:
// bits 0-1 code length, bit 2 trunk 0, bit 3 Italy (leading 0 kept),
// bit 4 North American plan (national number must start 2-9),
// bits 5+ a mask of allowed national lengths (bit 5+length).
const ROWS = new Int32Array(1000);
for (const [code, trunk, lengths] of TABLE) {
  if (code < 10) continue; // +1 is handled on its own below.
  let mask = 0;
  for (const len of lengths) mask |= 1 << (5 + len);
  ROWS[code] = mask | (code > 99 ? 3 : 2) | (trunk << 2) | (code === 39 ? 8 : 0);
}
const NANP_ROW = (1 << 15) | 1 | 16; // code length 1, length 10, starts 2-9

// Is the tail starting at `at` (first letter or # of the line) a well-formed
// extension running to `end`? Markers: x, ext, ext., extension, # in any
// letter case; then optional blanks, 1-6 digits, optional blanks, end.
function isExtension(buf, at, end) {
  const c = buf[at];
  let p;
  if (c === 35 || (c | 32) === 120) {
    p = at + 1; // "#" or "x"
  } else if ((c | 32) === 101) {
    // "ext", "ext." or "extension": the next two letters must be x, t.
    if (at + 2 >= end || (buf[at + 1] | 32) !== 120 || (buf[at + 2] | 32) !== 116) {
      return false;
    }
    p = at + 3;
    if (p < end && buf[p] === 46) {
      p++; // "ext."
    } else if (
      p + 5 < end &&
      (buf[p] | 32) === 101 && (buf[p + 1] | 32) === 110 &&
      (buf[p + 2] | 32) === 115 && (buf[p + 3] | 32) === 105 &&
      (buf[p + 4] | 32) === 111 && (buf[p + 5] | 32) === 110
    ) {
      p += 6; // "extension"
    }
  } else {
    return false;
  }
  while (p < end && (buf[p] === 32 || buf[p] === 9)) p++;
  let digits = 0;
  while (p < end && buf[p] >= 48 && buf[p] <= 57) {
    p++;
    digits++;
  }
  if (digits === 0 || digits > 6) return false;
  while (p < end && (buf[p] === 32 || buf[p] === 9)) p++;
  return p === end;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const names = readdirSync(inputDir);
let name = names[0];
for (const candidate of names) {
  if (candidate.endsWith(".in")) {
    name = candidate;
    break;
  }
}
const buf = readFileSync(inputDir + "/" + name);
const n = buf.length;

let out = Buffer.allocUnsafe(n + 64);
let pos = 0;
const dig = new Uint8Array(32);

let i = 0;
while (i < n) {
  // One line, scanned once to its LF (or the end of the file for a last
  // line without one). A CR right before the LF is part of the ending.
  let nd = 0; // digits seen in the number part
  let plus = false;
  let bad = false;
  let j = i;
  while (j < n) {
    const c = buf[j];
    if (c >= 48 && c <= 57) {
      if (nd < 32) dig[nd] = c - 48;
      nd++;
      j++;
    } else if (c === 10) {
      break;
    } else if (
      c === 32 || c === 9 || c === 45 || c === 46 ||
      c === 47 || c === 40 || c === 41
    ) {
      j++; // Noise: space, tab, hyphen, dot, slash, round brackets.
    } else if (c === 43 && !plus && nd === 0) {
      plus = true;
      j++;
    } else if (c === 13 && j + 1 < n && buf[j + 1] === 10) {
      j++; // CR of a CR LF ending; j now sits on the LF.
      break;
    } else if (c === 35 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      // First letter or #: the rest of the line must be an extension,
      // which is then dropped. Find the line's end to check the tail.
      let end = j;
      while (end < n && buf[end] !== 10) end++;
      let limit = end;
      if (end < n && buf[limit - 1] === 13) limit--;
      if (!isExtension(buf, j, limit)) bad = true;
      j = end;
      break;
    } else {
      // A second +, a + after a digit, or a character that is no noise:
      // the line is INVALID and the rest of it need not be read.
      bad = true;
      while (j < n && buf[j] !== 10) j++;
      break;
    }
  }
  const end = j;

  // Room for the longest answer ("+" and 14 digits, or INVALID) plus LF.
  if (pos + 16 > out.length) {
    const bigger = Buffer.allocUnsafe(out.length * 2);
    out.copy(bigger, 0, 0, pos);
    out = bigger;
  }

  let written = false;
  if (!bad && nd > 0) {
    // The international prefix: exactly one of +, 00, 011, the bare
    // ten-digit North American form, or no prefix at all.
    let start = 0; // index in dig where the calling code begins
    let row = 0;
    if (!plus && dig[0] === 0) {
      if (nd >= 2 && dig[1] === 0) start = 2;
      else if (nd >= 3 && dig[1] === 1 && dig[2] === 1) start = 3;
      else bad = true; // a trunk 0 naming no country
    } else if (!plus && nd === 10 && dig[0] >= 2) {
      row = NANP_ROW;
      start = -1; // answer is +1 followed by all ten digits
    }
    if (!bad && start >= 0) {
      // The calling code: 1, a two-digit row, or a three-digit row.
      // No row's code begins with another's, so at most one can match.
      const rest = nd - start;
      if (rest >= 1 && dig[start] === 0) {
        row = 0; // no calling code begins with 0 (a second prefix, say)
      } else if (rest >= 1 && dig[start] === 1) {
        row = NANP_ROW;
      } else if (rest >= 2 && ROWS[dig[start] * 10 + dig[start + 1]] !== 0) {
        row = ROWS[dig[start] * 10 + dig[start + 1]];
      } else if (rest >= 3) {
        row = ROWS[dig[start] * 100 + dig[start + 1] * 10 + dig[start + 2]];
      }
      if (row === 0) bad = true;
    }
    if (!bad) {
      if (start < 0) {
        out[pos++] = 43; // +
        out[pos++] = 49; // 1
        for (let k = 0; k < 10; k++) out[pos++] = dig[k] + 48;
        written = true;
      } else {
        let nat = start + (row & 3); // index where the national part begins
        let natLen = nd - nat;
        if ((row & 4) !== 0 && natLen > 0 && dig[nat] === 0) {
          nat++; // drop the one trunk 0
          natLen--;
        }
        const first = natLen > 0 ? dig[nat] : 0;
        const firstOk = (row & 8) !== 0
          ? true // Italy: a leading 0 is kept
          : (row & 16) !== 0
            ? first >= 2 // North American plan
            : first !== 0;
        if (natLen >= 0 && natLen <= 11 && (row & (1 << (5 + natLen))) !== 0 && firstOk) {
          out[pos++] = 43; // +
          for (let k = start; k < start + (row & 3); k++) out[pos++] = dig[k] + 48;
          for (let k = nat; k < nd; k++) out[pos++] = dig[k] + 48;
          written = true;
        }
      }
    }
  }
  if (!written) {
    // INVALID
    out[pos++] = 73;
    out[pos++] = 78;
    out[pos++] = 86;
    out[pos++] = 65;
    out[pos++] = 76;
    out[pos++] = 73;
    out[pos++] = 68;
  }
  out[pos++] = 10;

  i = end + 1; // past the LF; a final LF starts no extra line
}

const outName = name.endsWith(".in") ? name.slice(0, -3) + ".out" : name + ".out";
const outPath = outputDir + "/" + outName;
writeFileSync(outPath, out.subarray(0, pos), { mode: 0o644 });
// Best effort only: the output directory itself is never touched.
try {
  chmodSync(outPath, 0o644);
} catch {
  // The file is already written; a refused chmod changes nothing.
}
