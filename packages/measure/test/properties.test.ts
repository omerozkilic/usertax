import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode } from '@jridgewell/sourcemap-codec';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ArchiveError,
  LockfileError,
  SourceMapError,
  analyzeArchive,
  attributeBytes,
  pageMediaUrls,
  parseBunLock,
  parseNpmLock,
  parsePnpmLock,
  parseReactRouterManifest,
  parseSourceMap,
  parseYarnLock,
  referencedUrls,
  resolveUrl,
  stableKey,
  staticImports,
  stylesheetMediaUrls,
} from '@usertax/measure';

/**
 * Property-based tests (fast-check) of the readers of build output. A pull request builds its
 * own code, so every file the build writes is untrusted input to usertax: HTML, stylesheets,
 * JavaScript, source maps, manifests, lockfiles and APK / AAB / IPA archives.
 *
 * The properties are the promises the readers make: they return or throw the error they
 * document, they finish quickly, their results stay in bounds, and a path read from a page never
 * leads outside the build output. The seed is fixed so that a failure reproduces; to explore, run
 * for example `USERTAX_FUZZ_SEED=$RANDOM USERTAX_FUZZ_RUNS=5000 pnpm test properties`.
 */
const seed = Number(process.env['USERTAX_FUZZ_SEED'] ?? 0x5eed);
const numRuns = Number(process.env['USERTAX_FUZZ_RUNS'] ?? 200);
const settings = { seed, numRuns };

/** A reader may take this long on any one input before it counts as hanging. */
const TIME_LIMIT_MS = 1000;

function within<T>(read: () => T): T {
  const started = performance.now();
  const result = read();
  const elapsed = performance.now() - started;
  if (elapsed > TIME_LIMIT_MS) throw new Error(`took ${elapsed.toFixed(0)} ms`);
  return result;
}

const anyText = fc.string({ unit: 'binary', maxLength: 300 });

/** Text glued together from `pieces`, with a little noise: plausible and broken markup. */
function soup(pieces: readonly string[]): fc.Arbitrary<string> {
  return fc
    .array(
      fc.oneof(
        { weight: 5, arbitrary: fc.constantFrom(...pieces) },
        { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 4 }) },
      ),
      { maxLength: 40 },
    )
    .map((parts) => parts.join(''));
}

/** A short piece repeated many times: the shape of input that makes a reader quadratic. */
function repeated(pieces: readonly string[]): fc.Arbitrary<string> {
  return fc
    .tuple(fc.constantFrom(...pieces), fc.integer({ min: 1, max: 60_000 }))
    .map(([piece, times]) => piece.repeat(times));
}

const HTML = [
  '<',
  '>',
  '<img ',
  '<link ',
  '<script ',
  '<video ',
  '<style>',
  '</style>',
  '<!--',
  '-->',
  '<picture>',
  'src=',
  'href=',
  'rel=',
  'srcset=',
  'poster=',
  'as=',
  'type=',
  'stylesheet',
  'preload',
  'icon',
  'modulepreload',
  'image',
  'font',
  '"',
  "'",
  '=',
  ' ',
  '\n',
  '/',
  'a.png',
  '/assets/x.css',
  'url(',
  ')',
  '@font-face{',
  'src:',
  '}',
  '{',
  ';',
  'import',
  '(',
  'component-url=',
];
const CSS = [
  'url(',
  ')',
  '(',
  '"',
  "'",
  '@font-face',
  '{',
  '}',
  ';',
  ':',
  'src',
  ' ',
  '\n',
  'format(',
  'woff2',
  'a.png',
  'b.woff',
  '/x/y.svg',
  'data:image/png;base64,AAAA',
  '@import',
  'url(url(',
];
const JS = [
  'import ',
  'export ',
  ' from ',
  '{',
  '}',
  '*',
  ' as ',
  ';',
  '\n',
  '"',
  "'",
  '`',
  './a.js',
  '../b.js',
  '/c.js',
  'x',
  ',',
  '(',
  ')',
  'import(',
  'default',
  '//',
  '/*',
  '*/',
];

describe('readers of HTML and stylesheets', () => {
  const html = fc.oneof(anyText, soup(HTML), repeated(HTML));
  const css = fc.oneof(anyText, soup(CSS), repeated(CSS));

  it('referencedUrls returns strings and does not hang, on any page', () => {
    fc.assert(
      fc.property(html, (page) => {
        const urls = within(() => referencedUrls(page));
        expect(urls.every((url) => typeof url === 'string')).toBe(true);
      }),
      settings,
    );
  });

  it('pageMediaUrls returns at most 2000 strings and does not hang, on any page', () => {
    fc.assert(
      fc.property(html, (page) => {
        const urls = within(() => pageMediaUrls(page));
        expect(urls.length).toBeLessThanOrEqual(2000);
        expect(urls.every((url) => typeof url === 'string')).toBe(true);
      }),
      settings,
    );
  });

  it('stylesheetMediaUrls returns at most 2000 strings and does not hang, on any stylesheet', () => {
    fc.assert(
      fc.property(css, (sheet) => {
        const urls = within(() => stylesheetMediaUrls(sheet));
        expect(urls.length).toBeLessThanOrEqual(2000);
        expect(urls.every((url) => typeof url === 'string' && url !== '')).toBe(true);
      }),
      settings,
    );
  });

  it('staticImports returns only relative or root paths, and does not hang', () => {
    fc.assert(
      fc.property(fc.oneof(anyText, soup(JS), repeated(JS)), (code) => {
        const specifiers = within(() => staticImports(code));
        expect(specifiers.length).toBeLessThanOrEqual(5000);
        for (const specifier of specifiers) expect(specifier).toMatch(/^(?:\.{1,2}\/|\/)/);
      }),
      settings,
    );
  });
});

describe('paths read from a page', () => {
  const FILES = new Set([
    'index.html',
    'about/index.html',
    'assets/app.js',
    'assets/a b.css',
    'x.png',
  ]);
  const pathPiece = [
    '../',
    './',
    '/',
    '..',
    '.',
    'assets',
    'about',
    'app.js',
    'a b.css',
    'a%20b.css',
    '%2e%2e/',
    '%2F',
    '%',
    '%zz',
    '?q=1',
    '#frag',
    'http:',
    'https://x/',
    '//',
    '\\',
    '\n',
    'x.png',
    'C:',
    'index.html',
    'a/../',
    '\u0000',
  ];
  const urlLike = fc.oneof(anyText, soup(pathPiece));

  it('resolveUrl returns a file of the build output or nothing, never another path', () => {
    fc.assert(
      fc.property(
        urlLike,
        fc.oneof(fc.constant('.'), fc.constant('about'), soup(pathPiece)),
        (url, dir) => {
          const found = resolveUrl(url, dir, FILES);
          if (found !== undefined) expect(FILES.has(found)).toBe(true);
        },
      ),
      settings,
    );
  });

  it('stableKey keeps the directory, never grows, and does not throw', () => {
    fc.assert(
      fc.property(
        fc.oneof(anyText, soup(pathPiece.concat(['main-', 'DOR0Mk0h', '.js', '0a1b2c3d4e5f6789']))),
        (path) => {
          const key = stableKey(path);
          expect(key.length).toBeLessThanOrEqual(path.length);
          expect(key.startsWith(path.slice(0, path.lastIndexOf('/') + 1))).toBe(true);
          expect(stableKey(path)).toBe(key);
        },
      ),
      settings,
    );
  });
});

/**
 * Segments of generated code: [generated column, source index, source line, source column]. The
 * columns can be negative: the map is untrusted, and a delta can take a column below zero.
 */
const segments = fc
  .array(fc.tuple(fc.integer({ min: -10, max: 60 }), fc.nat(2), fc.nat(40), fc.nat(80)), {
    maxLength: 12,
  })
  .map((raw) => [...raw].sort((a, b) => a[0] - b[0]));

/** Generated code with lines, accents, CJK and astral characters (surrogate pairs in UTF-16). */
const generatedCode = fc.oneof(
  fc.string({ unit: 'binary', minLength: 1, maxLength: 400 }),
  fc
    .array(fc.constantFrom('a', 'é', '日', '😀', '𐀀', '\n', 'x;', ' '), {
      minLength: 1,
      maxLength: 120,
    })
    .map((parts) => parts.join('')),
);

/** Whether the pieces of the code that the segments cut out add up to the whole code. */
function expectEveryByteAccountedFor(code: string, map: ReturnType<typeof parseSourceMap>): void {
  const result = within(() => attributeBytes(code, map, 'dist/assets'));
  const packages = [...result.packages.values()].reduce((sum, bytes) => sum + bytes, 0);
  expect(packages + result.firstPartyBytes + result.unattributedBytes).toBe(
    Buffer.byteLength(code),
  );
}

describe('source maps', () => {
  it('parseSourceMap returns a map or throws a SourceMapError, for any text', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText,
          fc.json(),
          fc.jsonValue().map((v) => JSON.stringify(v)),
        ),
        (text) => {
          try {
            parseSourceMap(text);
          } catch (error) {
            expect(error).toBeInstanceOf(SourceMapError);
          }
        },
      ),
      settings,
    );
  });

  it('attributeBytes accounts for every byte of the code, whatever the map says', () => {
    const sources = [
      'src/a.js',
      'node_modules/left-pad/index.js',
      'webpack://x/./src/b.js',
      '../outside.js',
    ];
    fc.assert(
      fc.property(
        fc.array(segments, { minLength: 1, maxLength: 5 }),
        generatedCode,
        (lines, code) => {
          const mappings = encode(lines.map((line) => line.map(([c, s, l, k]) => [c, s, l, k])));
          const text = JSON.stringify({ version: 3, sources, mappings });
          expectEveryByteAccountedFor(code, parseSourceMap(text));
        },
      ),
      settings,
    );
  });

  it('attributeBytes accounts for every byte, and does not throw, for any mappings text', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9+/,;]{0,120}$/),
        generatedCode,
        (mappings, code) => {
          const text = JSON.stringify({ version: 3, sources: ['src/a.js', 'b.js'], mappings });
          expectEveryByteAccountedFor(code, parseSourceMap(text));
        },
      ),
      settings,
    );
  });
});

describe('manifests and lockfiles', () => {
  it('parseReactRouterManifest returns a manifest or nothing, and never throws', () => {
    const prefix = 'window.__reactRouterManifest=';
    fc.assert(
      fc.property(
        fc.oneof(
          anyText,
          fc.jsonValue().map((value) => `${prefix}${JSON.stringify(value)};`),
          anyText.map((text) => `${prefix}${text}`),
        ),
        (text) => {
          expect(() => parseReactRouterManifest(text)).not.toThrow();
        },
      ),
      settings,
    );
  });

  const jsonText = fc.oneof(
    anyText,
    fc.jsonValue().map((value) => JSON.stringify(value)),
  );
  const lockfiles: [string, (text: string) => unknown, fc.Arbitrary<string>][] = [
    ['package-lock.json', parseNpmLock, jsonText],
    ['bun.lock', parseBunLock, jsonText],
    // JSON is YAML too, so the same generator also reaches the structure checks of pnpm-lock.yaml.
    [
      'pnpm-lock.yaml',
      parsePnpmLock,
      fc.oneof(
        jsonText,
        soup([
          'importers:',
          '  .:',
          'packages:',
          "  'a@1':",
          '    resolution: {',
          '}',
          ':',
          '\n',
          '  ',
          '- ',
          '&a ',
          '*a',
          '!!str ',
          '? ',
          '"',
          "'",
          'lockfileVersion: 9.0\n',
          'snapshots:',
          'a@1: {}',
        ]),
      ),
    ],
    [
      'yarn.lock',
      (text) => parseYarnLock(text, []),
      soup([
        '__metadata:',
        'a@^1:',
        '"@x/y@npm:1":',
        '\n',
        '  ',
        '    ',
        'version "1.0.0"',
        'version: 1',
        'dependencies:',
        'b "^1"',
        'b: ^1',
        'resolution: ',
        '"',
        ',',
        ':',
        '#',
        'workspace:',
      ]),
    ],
  ];

  for (const [name, parse, text] of lockfiles) {
    it(`${name}: returns a dependency graph or throws a LockfileError, never anything else`, () => {
      fc.assert(
        fc.property(text, (input) => {
          try {
            within(() => parse(input));
          } catch (error) {
            expect(error).toBeInstanceOf(LockfileError);
          }
        }),
        settings,
      );
    });
  }
});

describe('APK, AAB and IPA archives', () => {
  const archives = fileURLToPath(new URL('./fixtures/archives/', import.meta.url));

  for (const name of ['app-release.apk', 'app-release.aab', 'Example.ipa']) {
    it(`${name} with damaged bytes is read or rejected with an ArchiveError`, async () => {
      const original = await readFile(join(archives, name));
      const directory = await mkdtemp(join(tmpdir(), 'usertax-zip-'));
      try {
        await fc.assert(
          fc.asyncProperty(
            fc.array(fc.tuple(fc.nat(original.length - 1), fc.nat(255)), {
              minLength: 1,
              maxLength: 16,
            }),
            fc.option(fc.nat(original.length), { nil: undefined }),
            async (changes, cut) => {
              const damaged = Buffer.from(original);
              for (const [position, value] of changes) damaged[position] = value;
              const file = join(directory, name);
              await writeFile(file, cut === undefined ? damaged : damaged.subarray(0, cut));
              const started = performance.now();
              try {
                await analyzeArchive({ file });
              } catch (error) {
                expect(error).toBeInstanceOf(ArchiveError);
              }
              expect(performance.now() - started).toBeLessThan(5 * TIME_LIMIT_MS);
            },
          ),
          { ...settings, numRuns: Math.min(numRuns, 100) },
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
