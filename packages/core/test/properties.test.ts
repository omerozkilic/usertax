import fc from 'fast-check';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { describe, expect, it } from 'vitest';
import {
  ReportValidationError,
  escapeText,
  globToRegExp,
  inlineCode,
  matchesGlob,
  parsePercent,
  parseQuantity,
  parseReport,
  parseReportText,
} from '@usertax/core';

/**
 * Property-based tests (fast-check) of the code that reads or prints untrusted text: reports
 * from a fork's pull request (ADR 0005), and metric ids derived from them. They complement the
 * mutation fuzzing of fuzz.test.ts, which damages one valid report; these generate the input.
 *
 * The seed is fixed so that a failure reproduces on any machine, and fast-check prints the
 * counterexample. To explore, run for example
 * `USERTAX_FUZZ_SEED=$RANDOM USERTAX_FUZZ_RUNS=5000 pnpm test properties`.
 */
const seed = Number(process.env['USERTAX_FUZZ_SEED'] ?? 0x5eed);
const numRuns = Number(process.env['USERTAX_FUZZ_RUNS'] ?? 200);
const settings = { seed, numRuns };

/** Any text, including lone surrogates, control characters and invisible characters. */
const anyText = fc.string({ unit: 'binary', maxLength: 300 });

/**
 * Random text almost never forms `<img src=x>` or `@someone`, so the escaping tests also get
 * text glued together from the pieces that matter to Markdown, HTML and GitHub.
 */
const PIECES = [
  '<',
  '>',
  '</',
  '/>',
  '<!--',
  '-->',
  '<img src=x onerror=alert(1)>',
  '<script>',
  '<details>',
  '[',
  ']',
  '(',
  ')',
  '](',
  'https://',
  'http://evil.example',
  'www.',
  'mailto:',
  '@',
  '@everyone',
  '#',
  '##',
  '-',
  '+',
  '1.',
  '>',
  '|',
  '| --- |',
  '`',
  '``',
  '```',
  '*',
  '**',
  '_',
  '~~',
  '!',
  '&lt;',
  '&#60;',
  '&amp;',
  '\\',
  ':',
  '.',
  '\n',
  '\r\n',
  '\t',
  ' ',
  '    ',
  'a',
  'octocat',
  '0',
  '\u0000',
  '\u202e',
  '\u200b',
  '\u2060',
  '😀',
  '👍🏽',
];
const markdownSoup = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom(...PIECES) },
      { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 4 }) },
    ),
    { maxLength: 30 },
  )
  .map((pieces) => pieces.join(''));
const hostileText = fc.oneof(anyText, markdownSoup);

describe('parseReportText and parseReport', () => {
  it('only ever return a report or throw a ReportValidationError, for any text', () => {
    fc.assert(
      fc.property(fc.oneof(anyText, fc.json()), (text) => {
        try {
          parseReportText(text);
        } catch (error) {
          expect(error).toBeInstanceOf(ReportValidationError);
        }
      }),
      settings,
    );
  });

  it('do the same for any JSON value', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        try {
          parseReport(value);
        } catch (error) {
          expect(error).toBeInstanceOf(ReportValidationError);
        }
      }),
      settings,
    );
  });

  it('reject any nesting depth with a message, not a stack overflow', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 300_000 }),
        fc.constantFrom('[', '{"a":'),
        (depth, opener) => {
          const closer = opener === '[' ? ']' : '}';
          const text = opener.repeat(depth) + (opener === '[' ? '' : '1') + closer.repeat(depth);
          expect(() => parseReportText(text)).toThrow(ReportValidationError);
        },
      ),
      { ...settings, numRuns: Math.min(numRuns, 40) },
    );
  });
});

const GFM = {
  allowDangerousHtml: true,
  extensions: [gfm()],
  htmlExtensions: [gfmHtml()],
};

/** The HTML that GitHub makes of text placed in a table cell, as the comment does. */
function renderCell(cell: string): string {
  return micromark(`| header |\n| --- |\n| ${cell} |`, GFM);
}

function tagNames(html: string): Set<string> {
  return new Set(
    [...html.matchAll(/<\/?([a-z][a-z0-9]*)/gi)].map((m) => (m[1] as string).toLowerCase()),
  );
}

const TABLE_TAGS = ['table', 'thead', 'tbody', 'tr', 'th', 'td'];

/**
 * A link or image attribute inside a tag, or an HTML comment. Text such as `src=x` is fine: it
 * is shown as text, because the `<` before it is escaped to `&lt;`.
 */
const LINK_OR_COMMENT = /<[^>]*\s(?:href|src)=|<!--/i;

describe('escaping of text from a report', () => {
  it('escapeText cannot add markup, links, images or mentions to a table cell', () => {
    fc.assert(
      fc.property(hostileText, (text) => {
        const html = renderCell(escapeText(text));
        expect([...tagNames(html)].filter((tag) => !TABLE_TAGS.includes(tag))).toEqual([]);
        expect(html).not.toMatch(LINK_OR_COMMENT);
        // One header row and one body row, whatever the text contains.
        expect(html.match(/<tr>/g)).toHaveLength(2);
        expect(html.match(/<td>/g)).toHaveLength(1);
        // `@` is followed by a word joiner, so nobody is mentioned.
        expect(html).not.toMatch(/@[\p{L}\p{N}_-]/u);
      }),
      settings,
    );
  });

  it('inlineCode keeps any text in one code span of one table cell', () => {
    fc.assert(
      fc.property(hostileText, (text) => {
        const html = renderCell(inlineCode(text));
        expect([...tagNames(html)].filter((tag) => ![...TABLE_TAGS, 'code'].includes(tag))).toEqual(
          [],
        );
        expect(html).not.toMatch(LINK_OR_COMMENT);
        expect(html.match(/<tr>/g)).toHaveLength(2);
        expect(html.match(/<td>/g)).toHaveLength(1);
        expect(html.match(/<code>/g)).toHaveLength(1);
      }),
      settings,
    );
  });
});

describe('matchesGlob', () => {
  // Characters with a meaning in the pattern or in a regular expression, and ordinary ones.
  const globChar = fc.constantFrom('a', 'b', '*', '?', '.', '[', ']', '/', '+', '😀');
  const small = fc.array(globChar, { maxLength: 12 }).map((chars) => chars.join(''));

  it('agrees with the regular expression it replaced, where that is fast', () => {
    fc.assert(
      fc.property(small, small, (value, pattern) => {
        expect(matchesGlob(value, pattern)).toBe(globToRegExp(pattern).test(value));
      }),
      { ...settings, numRuns: Math.max(numRuns, 500) },
    );
  });

  it('never throws, for any pattern and value', () => {
    fc.assert(
      fc.property(anyText, anyText, (value, pattern) => {
        expect(typeof matchesGlob(value, pattern)).toBe('boolean');
      }),
      settings,
    );
  });

  it('is not slowed down by a pattern with many stars on a long value (ReDoS)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 100, max: 600 }),
        (stars, length) => {
          // `*a*a*…*b` on a value of `a`s: it can never match, and a regular expression tries
          // about length^stars ways before it finds out.
          const pattern = `${'*a'.repeat(stars)}*b`;
          const started = performance.now();
          expect(matchesGlob('a'.repeat(length), pattern)).toBe(false);
          expect(performance.now() - started).toBeLessThan(250);
        },
      ),
      settings,
    );
  });
});

describe('budget limits', () => {
  const quantityText = fc.oneof(
    anyText,
    fc
      .tuple(
        fc.double({ noNaN: true }),
        fc.constantFrom('', ' ', 'B', 'kB', 'MiB', 'GB', 'ms', 's', '%'),
      )
      .map(([amount, suffix]) => `${amount}${suffix}`),
  );

  it('parseQuantity returns a finite number or throws a RangeError', () => {
    fc.assert(
      fc.property(
        fc.oneof(quantityText, fc.double()),
        fc.constantFrom('bytes', 'ms', 'score', 'unitless'),
        (value, unit) => {
          try {
            expect(Number.isFinite(parseQuantity(value, unit))).toBe(true);
          } catch (error) {
            expect(error).toBeInstanceOf(RangeError);
          }
        },
      ),
      settings,
    );
  });

  it('parsePercent returns a finite number or throws a RangeError', () => {
    fc.assert(
      fc.property(fc.oneof(quantityText, fc.double()), (value) => {
        try {
          expect(Number.isFinite(parsePercent(value))).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(RangeError);
        }
      }),
      settings,
    );
  });
});

it('runs the property tests with the documented settings', () => {
  expect(Number.isInteger(seed) && numRuns > 0).toBe(true);
});
