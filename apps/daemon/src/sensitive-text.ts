const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\b/g,
];
/** In assignments like `password = value` only the value is masked (`parola`, `şifre`: Turkish for password) */
const ASSIGNMENT = /\b(pass(?:word|wd)?|secret|token|api[_-]?key|parola|şifre)(\s*[:=]\s*)(["']?)([^\s"']{6,})\3/gi;

export const MASK = '[redacted]';
/** Mask written by earlier versions; already-masked values are not counted again */
const LEGACY_MASK = '[gizlendi]';

/** Masks key, token and password patterns; also returns how many places were changed. */
export function maskSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      count += 1;
      return MASK;
    });
  }
  out = out.replace(ASSIGNMENT, (whole, key: string, sep: string, quote: string, value: string) => {
    if (value === MASK || value === LEGACY_MASK) return whole;
    count += 1;
    return `${key}${sep}${quote}${MASK}${quote}`;
  });
  return { text: out, count };
}

// The lookahead pins the end of the name, so a long token cannot make the match backtrack.
const CODE_VALUE = /^(?:\.{3}|[!&*~+([-])*(?:[$#]?\{)?([A-Za-z_$][\w$]*)(?![\w$])([\w$.?!()[\]<>{},;:|&*=`-]*)$/;
const CODE_ACCESS = /^(?:\?\.|\.|::|->|[([<])/;
const CODE_END = /^(?:$|[?!)\]>},;|&:])/;

/** `string;`, `Symbol()` and `opts.getKey?.()` are code. `hunter2;` and `abc-123-def` read as pasted values. */
function isExpression(value: string): boolean {
  // A regex literal such as /^[a-f0-9]{64}$/ opens with a character no encoded key contains.
  if (/^\/[\^\\[(]/.test(value)) return true;
  const [, name, rest] = CODE_VALUE.exec(value) ?? [];
  if (name === undefined || rest === undefined) return false;
  return CODE_ACCESS.test(rest) || (!/\d/.test(name) && CODE_END.test(rest));
}

/**
 * Decides whether text may leave the machine. `maskSecrets` over-masks on purpose: its assignment
 * rule also matches a type annotation or a call after a name such as token. Rejecting a whole
 * review for those blocks most changes near auth code. With `sourceCode`, an unquoted expression
 * or a string interpolation is not a credential. Quoted literals, values pasted into a string and
 * known key formats always count.
 */
export function containsSecret(text: string, sourceCode = false): boolean {
  if (SECRET_PATTERNS.some(pattern => text.search(pattern) !== -1)) return true;
  // Matches arrive in order, so one pass tracks whether each sits inside a string on its line.
  let scanned = 0;
  let quote = '';
  const insideString = (index: number) => {
    for (; scanned < index; scanned += 1) {
      const ch = text[scanned]!;
      if (ch === '\n') quote = '';
      else if (ch === '\\') scanned += 1;
      else if (quote ? ch === quote : ch === '"' || ch === "'" || ch === '`') quote = quote ? '' : ch;
    }
    return quote !== '';
  };
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[4]!;
    if (value === MASK || value === LEGACY_MASK) continue;
    if (!sourceCode || match[3]) return true;
    if (insideString(match.index) ? !/^[$#]?\{[A-Za-z_$]/.test(value) : !isExpression(value)) return true;
  }
  return false;
}

const CONTROL_AND_BIDI = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Masks secrets (including unterminated private key blocks) and removes unsafe
 * control characters on the full input BEFORE any splitting or clipping.
 */
export function sanitizeHandoffText(
  raw: string,
  options: { strictControls?: boolean } = {},
): { text: string; maskedSecrets: number } {
  const masked = maskSecrets(raw);
  let text = masked.text.replaceAll('\0', '');
  if (options.strictControls) {
    // Match phoneChatText before sizing so CRLF normalization never triggers eviction.
    text = text.replace(/\r\n?/g, '\n').replace(LONE_SURROGATE, '').replace(CONTROL_AND_BIDI, ' ');
  }
  return { text: text.trim(), maskedSecrets: masked.count };
}
