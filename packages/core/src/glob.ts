/**
 * Minimal glob matching for app ids and metric ids: `*` matches any sequence of characters
 * (including `.`, `/` and brackets), `?` matches one character. Everything else, including `[` and
 * `]`, is literal, so `route[*].js.gzip` selects the gzip JS size of every route.
 */

/**
 * The glob as a regular expression, for other tools. It is not used by {@link matchesGlob}: a
 * regular expression backtracks, so a pattern with several `*` takes polynomial time on a long
 * value that does not match (`*a*a*a*a*b` on 512 `a`s does not finish).
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'u');
}

/**
 * Whether `value` matches the glob `pattern`. The values are metric ids made from names in an
 * untrusted report, so matching must not depend on how the pattern is written: this is the
 * classic two-pointer matcher that remembers only the last `*`, which takes at most
 * `pattern length × value length` steps whatever the pattern.
 */
export function matchesGlob(value: string, pattern: string): boolean {
  // Code points, like the `u` flag of the regular expression: `?` is one character, not one
  // UTF-16 unit.
  const text = Array.from(value);
  const glob = Array.from(pattern);
  let t = 0;
  let g = 0;
  let star = -1; // index of the last `*` in the glob
  let resume = 0; // where in the text the last `*` currently stops matching
  while (t < text.length) {
    const char = glob[g];
    if (char === '*') {
      star = g;
      resume = t;
      g += 1;
    } else if (g < glob.length && (char === '?' || char === text[t])) {
      g += 1;
      t += 1;
    } else if (star !== -1) {
      // Let the last `*` take one more character and try again after it.
      resume += 1;
      t = resume;
      g = star + 1;
    } else {
      return false;
    }
  }
  while (glob[g] === '*') g += 1;
  return g === glob.length;
}
