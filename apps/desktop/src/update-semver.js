// Pure SemVer comparison, release note sanitization, and GitHub Release URL validation
// for AgentVan Desktop auto-updates.

export const UPDATE_REPO_OWNER = 'barantutal';
export const UPDATE_REPO_NAME = 'AgentVan';
export const RELEASES_BASE_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * @typedef {{
 *   major: number,
 *   minor: number,
 *   patch: number,
 *   prerelease: string[],
 *   raw: string,
 *   normalized: string
 * }} ParsedSemver
 */

/**
 * Parses a SemVer string (with optional leading "v"). Returns null if invalid.
 * @param {unknown} input
 * @returns {ParsedSemver | null}
 */
export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split('.') : [];
  const normalized = `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}`;
  return { major, minor, patch, prerelease, raw: trimmed, normalized };
}

/**
 * Returns true if the version string is a valid SemVer with a prerelease identifier.
 * @param {unknown} input
 */
export function isPrerelease(input) {
  const parsed = parseSemver(input);
  return parsed !== null && parsed.prerelease.length > 0;
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 if a < b, 0 if a == b, 1 if a > b, or null if either is invalid.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const field of /** @type {const} */ (['major', 'minor', 'patch'])) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

/**
 * Returns true strictly when `candidate` is a valid, non-prerelease version newer than `current`.
 * Prevents downgrades, same-version loops, and prerelease delivery on the stable channel.
 * @param {string} current
 * @param {unknown} candidate
 * @param {{ allowPrerelease?: boolean }} [options]
 */
export function isStrictUpgrade(current, candidate, options = {}) {
  const allowPrerelease = options.allowPrerelease === true;
  const parsedCandidate = parseSemver(candidate);
  const parsedCurrent = parseSemver(current);
  if (!parsedCandidate || !parsedCurrent) return false;
  if (!allowPrerelease && parsedCandidate.prerelease.length > 0) return false;
  const cmp = compareSemver(parsedCandidate.normalized, parsedCurrent.normalized);
  return cmp === 1;
}

/**
 * Builds a strictly validated GitHub Release URL for the AgentVan repository.
 * Rejects arbitrary URLs or invalid version strings by falling back to `/releases/latest`.
 * @param {unknown} version
 */
export function buildReleaseUrl(version) {
  const parsed = parseSemver(version);
  if (!parsed) return `${RELEASES_BASE_URL}/latest`;
  return `${RELEASES_BASE_URL}/tag/v${encodeURIComponent(parsed.normalized)}`;
}

/**
 * Validates that a URL points strictly to the official AgentVan GitHub Releases page.
 * @param {unknown} url
 */
export function isTrustedReleaseUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return false;
    const prefix = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;
    return parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`);
  } catch {
    return false;
  }
}

const MAX_RELEASE_NOTES_LENGTH = 12_000;

/**
 * Decodes basic HTML character references.
 * @param {string} text
 */
function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, code) => {
    switch (code) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos':
      case '#39': return "'";
      case 'nbsp': return ' ';
      default: {
        if (code.startsWith('#x') || code.startsWith('#X')) {
          const cp = Number.parseInt(code.slice(2), 16);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        }
        if (code.startsWith('#')) {
          const cp = Number.parseInt(code.slice(1), 10);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        }
        return entity;
      }
    }
  });
}

/**
 * Converts untrusted release notes (plain text, Markdown, GitHub Atom HTML, or array of notes)
 * into clean, safe plain/Markdown text with all HTML tags, scripts, and styles removed.
 * Never returns executable HTML.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeReleaseNotes(raw) {
  let source = '';
  if (typeof raw === 'string') {
    source = raw;
  } else if (Array.isArray(raw)) {
    source = raw
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object') {
          const version = typeof entry.version === 'string' ? `## ${entry.version}\n` : '';
          const note = typeof entry.note === 'string' ? entry.note : '';
          return `${version}${note}`.trim();
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  } else {
    return null;
  }

  let text = source.replace(/\r\n?/g, '\n');
  // Drop script/style/iframe/object/svg blocks entirely including their contents.
  text = text.replace(/<\s*(script|style|iframe|object|embed|svg|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  // Convert common structural HTML elements from GitHub's Atom feed into safe Markdown/text.
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\s*h[1-6]\b[^>]*>/gi, '\n### ');
  text = text.replace(/<\s*\/\s*h[1-6]\s*>/gi, '\n');
  text = text.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\s*\/\s*(p|div|li|ul|ol|blockquote|pre|tr)\s*>/gi, '\n');
  text = text.replace(/<\s*code\b[^>]*>/gi, '`');
  text = text.replace(/<\s*\/\s*code\s*>/gi, '`');
  // Strip all remaining HTML tags and comments.
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text);
  // Strip control characters except tab and newline.
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  // Normalize excessive blank lines.
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  if (text.length > MAX_RELEASE_NOTES_LENGTH) {
    text = `${text.slice(0, MAX_RELEASE_NOTES_LENGTH).trimEnd()}\n\n…`;
  }
  return text;
}
