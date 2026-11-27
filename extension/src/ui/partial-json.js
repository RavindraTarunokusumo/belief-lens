// Best-effort parser for an incomplete JSON prefix (streamed model output).
// parsePartialJson(text) -> object (never throws). Open strings/arrays/objects are
// closed; dangling keys and incomplete literals/numbers are dropped.

const NONE = Symbol('none');
const LITERALS = [
  ['true', true],
  ['false', false],
  ['null', null],
];
const NUM_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WS_RE = /[ \t\r\n]/;
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '/': '/', '\\': '\\', '"': '"' };

class Parser {
  constructor(s) {
    this.s = s;
    this.i = 0;
    this.stop = false;
  }

  ws() {
    const { s } = this;
    while (this.i < s.length && WS_RE.test(s[this.i])) this.i++;
  }

  eof() {
    return this.i >= this.s.length;
  }

  value() {
    this.ws();
    if (this.eof() || this.stop) return NONE;
    const c = this.s[this.i];
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === '"') return this.string().value;
    if (c === '-' || (c >= '0' && c <= '9')) return this.number();
    for (const [lit, val] of LITERALS) {
      if (this.s.startsWith(lit, this.i)) {
        this.i += lit.length;
        return val;
      }
      const rest = this.s.slice(this.i);
      if (rest.length < lit.length && lit.startsWith(rest)) {
        this.i = this.s.length; // incomplete literal -> drop
        return NONE;
      }
    }
    this.stop = true; // garbage
    return NONE;
  }

  number() {
    NUM_RE.lastIndex = this.i;
    const m = NUM_RE.exec(this.s);
    if (!m) {
      // a lone "-" at EOF is incomplete; anything else is garbage
      if (this.i + 1 >= this.s.length) this.i = this.s.length;
      else this.stop = true;
      return NONE;
    }
    this.i += m[0].length;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : NONE;
  }

  // Returns { value, closed }. For an unterminated string, value is the decoded prefix.
  string() {
    const { s } = this;
    this.i++; // opening quote
    let out = '';
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '"') {
        this.i++;
        return { value: out, closed: true };
      }
      if (c === '\\') {
        if (this.i + 1 >= s.length) {
          this.i = s.length; // dangling backslash
          break;
        }
        const e = s[this.i + 1];
        if (e === 'u') {
          const hex = s.slice(this.i + 2, this.i + 6);
          if (hex.length < 4) {
            this.i = s.length; // incomplete escape at EOF
            break;
          }
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 6;
          } else {
            out += 'u';
            this.i += 2;
          }
          continue;
        }
        out += e in ESCAPES ? ESCAPES[e] : e;
        this.i += 2;
        continue;
      }
      out += c;
      this.i++;
    }
    return { value: out, closed: false };
  }

  object() {
    this.i++; // {
    const obj = {};
    while (!this.stop) {
      this.ws();
      if (this.eof()) return obj;
      const c = this.s[this.i];
      if (c === '}') {
        this.i++;
        return obj;
      }
      if (c === ',') {
        this.i++;
        continue;
      }
      if (c !== '"') {
        this.stop = true;
        return obj;
      }
      const key = this.string();
      if (!key.closed) return obj; // dangling key
      this.ws();
      if (this.eof()) return obj;
      if (this.s[this.i] !== ':') {
        this.stop = true;
        return obj;
      }
      this.i++;
      const v = this.value();
      if (v === NONE) return obj; // key without a renderable value yet
      if (key.value !== '__proto__') obj[key.value] = v;
    }
    return obj;
  }

  array() {
    this.i++; // [
    const arr = [];
    while (!this.stop) {
      this.ws();
      if (this.eof()) return arr;
      const c = this.s[this.i];
      if (c === ']') {
        this.i++;
        return arr;
      }
      if (c === ',') {
        this.i++;
        continue;
      }
      const v = this.value();
      if (v === NONE) return arr;
      arr.push(v);
    }
    return arr;
  }
}

/** @param {string} text raw (possibly truncated) JSON text, optionally in a ```json fence */
export function parsePartialJson(text) {
  try {
    let s = typeof text === 'string' ? text : text == null ? '' : String(text);
    s = s.replace(/^﻿/, '').replace(/^\s*```[a-zA-Z]*\s*/, '');
    const start = s.search(/[{[]/);
    if (start < 0) return {};
    const p = new Parser(s.slice(start));
    const v = p.value();
    return v !== NONE && v !== null && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}
