import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import Cubic from '../src/engine/xctid/cubic.ts';
import type { XDocument } from '../src/engine/xctid/dom.ts';
import {
  AnimationFrameDataError,
  AnimationFrameNotFoundError,
  InterpolationInputError,
} from '../src/engine/xctid/errors.ts';
import { interpolate } from '../src/engine/xctid/interpolate.ts';
import { convertRotationToMatrix } from '../src/engine/xctid/rotation.ts';
import {
  animationRows,
  assembleTransactionId,
  resolveSignChunkUrl,
} from '../src/engine/xctid/transaction.ts';
import { floatToHex, handleXMigration, isOdd, isUsableShell } from '../src/engine/xctid/utils.ts';

describe('isOdd', () => {
  test('odd -> -1, even -> 0', () => {
    expect(isOdd(1)).toBe(-1);
    expect(isOdd(3)).toBe(-1);
    expect(isOdd(0)).toBe(0);
    expect(isOdd(2)).toBe(0);
  });
});

describe('floatToHex', () => {
  test('integer values', () => {
    expect(floatToHex(0)).toBe('');
    expect(floatToHex(255)).toBe('FF');
    expect(floatToHex(16)).toBe('10');
  });
  test('fractional values keep a hex fraction', () => {
    expect(floatToHex(1.5)).toBe('1.8');
  });
});

describe('interpolate', () => {
  test('numeric midpoint', () => {
    expect(interpolate([0, 0, 0], [10, 20, 30], 0.5)).toEqual([5, 10, 15]);
  });
  test('endpoints', () => {
    expect(interpolate([2], [8], 0)).toEqual([2]);
    expect(interpolate([2], [8], 1)).toEqual([8]);
  });
  test('throws a typed error on length mismatch', () => {
    expect(() => interpolate([1], [1, 2], 0.5)).toThrow(InterpolationInputError);
  });
});

describe('convertRotationToMatrix', () => {
  test('0 degrees is identity', () => {
    const m = convertRotationToMatrix(0);
    expect(m[0]).toBeCloseTo(1, 6);
    expect(m[1]).toBeCloseTo(0, 6);
    expect(m[2]).toBeCloseTo(0, 6);
    expect(m[3]).toBeCloseTo(1, 6);
  });
  test('90 degrees rotates', () => {
    const m = convertRotationToMatrix(90);
    expect(m[0]).toBeCloseTo(0, 6);
    expect(m[1]).toBeCloseTo(-1, 6);
    expect(m[2]).toBeCloseTo(1, 6);
    expect(m[3]).toBeCloseTo(0, 6);
  });
});

describe('Cubic.getValue', () => {
  // Control points (1/3,1/3),(2/3,2/3) trace the identity line y=x.
  const c = new Cubic([1 / 3, 1 / 3, 2 / 3, 2 / 3]);
  test('clamps at 0 and 1', () => {
    expect(c.getValue(0)).toBeCloseTo(0, 6);
    expect(c.getValue(1)).toBeCloseTo(1, 6);
  });
  test('midpoint ~ identity', () => {
    expect(c.getValue(0.5)).toBeCloseTo(0.5, 3);
  });
});

describe('assembleTransactionId', () => {
  test('XOR-cloaks [keyBytes | timeBytes(LE) | sha256(data)[0:16] | 3] behind a random head byte', async () => {
    const keyBytes = [1, 2, 3, 4, 5, 6, 7, 8];
    const animationKey = 'abc';
    const method = 'GET';
    const path = '/i/api/graphql/foo/Bar';
    const timeNow = 1000;
    const randomNum = 42;

    const id = await assembleTransactionId(
      keyBytes,
      animationKey,
      method,
      path,
      timeNow,
      randomNum,
    );
    const bytes = [...Buffer.from(id, 'base64')];

    // Head byte is the random cloak; the rest is XOR'd with it.
    expect(bytes[0]).toBe(randomNum);
    const payload = bytes.slice(1).map((b) => b ^ randomNum);

    // keyBytes first
    expect(payload.slice(0, 8)).toEqual(keyBytes);
    // little-endian time bytes: 1000 = 0x03E8 -> [0xE8, 0x03, 0, 0]
    expect(payload.slice(8, 12)).toEqual([0xe8, 0x03, 0, 0]);
    // first 16 bytes of sha256 of the exact data string
    const data = `${method}!${path}!${timeNow}obfiowerehiring${animationKey}`;
    const expectedHash = [...createHash('sha256').update(data, 'utf8').digest()].slice(0, 16);
    expect(payload.slice(12, 28)).toEqual(expectedHash);
    // trailing ADDITIONAL_RANDOM_NUMBER
    expect(payload[28]).toBe(3);
    // no base64 padding
    expect(id).not.toContain('=');
  });

  test('omitting randomNum still produces a decodable id of the right length', async () => {
    const id = await assembleTransactionId([0, 0], 'k', 'POST', '/x', 5);
    const bytes = [...Buffer.from(id, 'base64')];
    // 1 head + 2 key + 4 time + 16 hash + 1 trailing = 24
    expect(bytes.length).toBe(24);
  });
});

describe('handleXMigration', () => {
  // A minimal X shell; `withRuntime` toggles whether it carries the `ondemand.s`
  // manifest the transaction-id generator needs (the legacy responsive-web shell)
  // or the newer "x-web" logged-out shell that dropped it.
  const shell = (marker: string, withRuntime: boolean): string => {
    const runtime = withRuntime ? 'chunk={"ondemand.s":1}' : 'src="entry-client-logged-out.js"';
    return `<html><head><meta name="twitter-site-verification" content="k"/><script>${runtime}</script></head><body>${marker}</body></html>`;
  };

  const fakeFetch = (routes: (url: string) => string, seen?: string[]): typeof fetch =>
    (async (url: string | URL | Request): Promise<Response> => {
      const u = typeof url === 'string' ? url : url.toString();
      seen?.push(u);
      return new Response(routes(u), { status: 200 });
    }) as unknown as typeof fetch;

  const noSleep = { sleep: async () => {} };

  test('skips migrated paths and returns the first shell that carries the runtime', async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch((u) => {
      if (new URL(u).pathname === '/') return shell('root', false); // x-web, no frames → unusable
      if (u.endsWith('/i/bookmarks')) return shell('bookmarks', false); // migrated → no runtime
      if (u.endsWith('/settings')) return shell('settings', true); // legacy → has runtime
      return shell('later', true);
    }, seen);

    const doc = await handleXMigration(fetchImpl, noSleep);
    expect(doc.documentElement.outerHTML).toContain('ondemand.s');
    expect(doc.documentElement.outerHTML).toContain('settings');
    // stops at the first legacy shell; never falls through to later paths
    expect(seen.map((u) => new URL(u).pathname)).toEqual(['/', '/i/bookmarks', '/settings']);
  });

  // 2026-09-25: every logged-out path is now x-web (307 → /i/jf/onboarding), and
  // the root x-web shell still carries the verification key and the four
  // loading-x-anim frames. Only the indices moved, into a lazy `sign.o` chunk.
  test('accepts the x-web shell when it carries the key, the frames and its entry script', async () => {
    const xweb =
      '<html><head><meta name="twitter-site-verification" content="k"/>' +
      '<script type="module" src="https://abs.twimg.com/x-web/x-web/entry-client-logged-out-Ab12.js"></script>' +
      '</head><body><svg id="loading-x-anim-0"></svg></body></html>';
    const seen: string[] = [];
    const doc = await handleXMigration(
      fakeFetch(() => xweb, seen),
      noSleep,
    );
    expect(doc.documentElement.outerHTML).toContain('entry-client-logged-out');
    expect(seen.map((u) => new URL(u).pathname)).toEqual(['/']);
  });

  test('returns the first shell immediately when it already carries the runtime', async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(() => shell('first', true), seen);
    const doc = await handleXMigration(fetchImpl, noSleep);
    expect(doc.documentElement.outerHTML).toContain('ondemand.s');
    expect(seen).toHaveLength(1);
  });

  test('keeps trying further rounds while X serves the legacy shell only per request', async () => {
    // The rollout is a per-request split: the first full pass gets only x-web shells,
    // the same path serves the legacy runtime on a later round.
    const seen: string[] = [];
    let calls = 0;
    const fetchImpl = fakeFetch((u) => {
      calls += 1;
      return u.endsWith('/home') && calls > 8 ? shell('home-round-2', true) : shell('xweb', false);
    }, seen);
    const sleeps: number[] = [];
    const doc = await handleXMigration(fetchImpl, { sleep: async (ms) => void sleeps.push(ms) });
    expect(doc.documentElement.outerHTML).toContain('home-round-2');
    expect(sleeps).toHaveLength(1); // exactly one pause, between round 1 and round 2
    expect(sleeps[0]).toBeGreaterThanOrEqual(400);
    expect(seen.length).toBe(8 + 5); // full first round, then /, /i/bookmarks, /settings, /notifications, /home
  });

  test('falls back to the last fetched document when no path carries the runtime', async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(
      (u) => (u.endsWith('/i/flow/login') ? shell('login-last', false) : shell('other', false)),
      seen,
    );
    const doc = await handleXMigration(fetchImpl, { rounds: 2, ...noSleep });
    // last path tried is /i/flow/login → its document is returned even without the runtime,
    // so the downstream generator throws the precise ondemand error, not a transport one.
    expect(doc.documentElement.outerHTML).toContain('login-last');
    expect(seen).toHaveLength(16); // 8 paths × 2 rounds
  });

  test('rethrows when every candidate fetch fails', async () => {
    const fetchImpl = (async (): Promise<Response> =>
      new Response('nope', {
        status: 503,
        statusText: 'Service Unavailable',
      })) as unknown as typeof fetch;
    await expect(handleXMigration(fetchImpl, noSleep)).rejects.toMatchObject({
      code: 'X_HOMEPAGE_FETCH_ERROR',
    });
  });
});

describe('resolveSignChunkUrl', () => {
  const ENTRY = 'https://abs.twimg.com/x-web/x-web/entry-client-logged-out-Ab12.js';
  const html = `<script type="module" src="${ENTRY}"></script>`;
  const files = (map: Record<string, string>, seen?: string[]): typeof fetch =>
    (async (url: string | URL | Request): Promise<Response> => {
      const u = url.toString();
      seen?.push(u);
      const body = map[u];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch;

  // Live shape: the entry statically imports assets/sentry-filter-*.js, which
  // lazy-loads the signer with import(`./sign.o-<hash>.js`), relative to itself.
  test('follows the entry into the chunk that lazy-loads the signer', async () => {
    const seen: string[] = [];
    const url = await resolveSignChunkUrl(
      html,
      files(
        {
          [ENTRY]:
            'import{a as b}from"./assets/react-X1.js";import{t as v}from"./assets/sentry-filter-Q9.js";',
          'https://abs.twimg.com/x-web/x-web/assets/react-X1.js': 'export{}',
          'https://abs.twimg.com/x-web/x-web/assets/sentry-filter-Q9.js':
            'function af(){return import(`./sign.o-C5ulstet.js`).then(e=>e.default())}',
        },
        seen,
      ),
    );
    expect(url).toBe('https://abs.twimg.com/x-web/x-web/assets/sign.o-C5ulstet.js');
    expect(seen).toHaveLength(3);
  });

  test('uses a reference in the entry itself without fetching further', async () => {
    const seen: string[] = [];
    const url = await resolveSignChunkUrl(
      html,
      files({ [ENTRY]: 'x=()=>import("./assets/sign.o-Zz9.js")' }, seen),
    );
    expect(url).toBe('https://abs.twimg.com/x-web/x-web/assets/sign.o-Zz9.js');
    expect(seen).toEqual([ENTRY]);
  });

  test('returns null when the shell has no x-web entry', async () => {
    expect(await resolveSignChunkUrl('<html></html>', files({}))).toBeNull();
  });

  test('returns null when no chunk references the signer', async () => {
    expect(await resolveSignChunkUrl(html, files({ [ENTRY]: 'export{}' }))).toBeNull();
  });

  // 2026-11-04 live shape (issue #6): chunk names are bare content hashes, so the
  // `sign.o-` prefix is gone. The entry statically imports assets/DVJUewZa.js,
  // which lazy-loads the signer with import(`./DDz5hO08.js`).then(e=>e.default());
  // the signer is recognized by its key-byte index reads `(e[4],16)`.
  const SIGNER_SRC = 'var a=P.x(e[4],16),b=P.y(e[39],16),c=P.z(e[45],16),d=P.w(e[28],16)';

  test('finds a hash-named signer by content behind a default-export lazy import', async () => {
    const seen: string[] = [];
    const url = await resolveSignChunkUrl(
      html,
      files(
        {
          [ENTRY]: 'import{a}from"./assets/BErNx6WF.js";import{b}from"./assets/DVJUewZa.js";',
          'https://abs.twimg.com/x-web/x-web/assets/BErNx6WF.js':
            'const q=()=>import(`./Bth3c7GT.js`);export{}',
          'https://abs.twimg.com/x-web/x-web/assets/DVJUewZa.js':
            'var nh;function rh(){return nh??=k(()=>import(`./DDz5hO08.js`).then(e=>e.default()),[]),nh}',
          'https://abs.twimg.com/x-web/x-web/assets/DDz5hO08.js': SIGNER_SRC,
        },
        seen,
      ),
    );
    expect(url).toBe('https://abs.twimg.com/x-web/x-web/assets/DDz5hO08.js');
    // plain lazy imports (no .default() call) are never fetched
    expect(seen).not.toContain('https://abs.twimg.com/x-web/x-web/assets/Bth3c7GT.js');
  });

  test('skips a default-export lazy chunk that carries no key-byte indices', async () => {
    const url = await resolveSignChunkUrl(
      html,
      files({
        [ENTRY]:
          'a=()=>import(`./assets/Decoy1.js`).then(e=>e.default());' +
          'b=()=>import(`./assets/Real22.js`).then(m=>m.default())',
        'https://abs.twimg.com/x-web/x-web/assets/Decoy1.js': 'export default ()=>parseInt(x,16)',
        'https://abs.twimg.com/x-web/x-web/assets/Real22.js': SIGNER_SRC,
      }),
    );
    expect(url).toBe('https://abs.twimg.com/x-web/x-web/assets/Real22.js');
  });

  test('returns null when default-export lazy chunks carry no key-byte indices', async () => {
    const url = await resolveSignChunkUrl(
      html,
      files({
        [ENTRY]: 'a=()=>import(`./assets/Decoy1.js`).then(e=>e.default())',
        'https://abs.twimg.com/x-web/x-web/assets/Decoy1.js': 'export default 1',
      }),
    );
    expect(url).toBeNull();
  });
});

// Issue #7 (2026-12): X's shell now also carries `<style id="loading-x-anim-css">`
// and a `<div id="loading-x-anim-svgs">` wrapper ahead of the four SVG frames, so a
// prefix match yielded six elements and `frames[keyBytes[5] % 4]` landed on the
// style/wrapper (throw) or on the wrong frame (bad key → silent 404s).
describe('animationRows', () => {
  const X_LOGO = 'M18.244 2.25h3.308l-7.227 8.26z';
  const frameSvg = (n: number, d: string) =>
    `<svg viewBox="0 0 24 24" id="loading-x-anim-${n}"><g><path d="${X_LOGO}" /><path d="${d}" /></g></svg>`;
  const ANIM_D = [
    'M 10,30 C 0,1 2,3 4,5 h 6 s 7,8 9,10 C 11,12 13,14 15,16',
    'M 10,30 C 100,101 h 102',
    'M 10,30 C 200,201 h 202 C 203,204',
    'M 10,30 C 30,31 h 32',
  ];
  const doc = (body: string, head = ''): XDocument =>
    parseHTML(`<html><head>${head}</head><body>${body}</body></html>`).window
      .document as unknown as XDocument;
  const decoyCss = '<style id="loading-x-anim-css">.r-1o6y9o{position:absolute}</style>';
  const current = doc(
    `<div id="loading-x-anim-svgs">${ANIM_D.map((d, n) => frameSvg(n, d)).join('')}</div>`,
    decoyCss,
  );

  test('picks the frame by its numbered id, ignoring the css + wrapper decoys', () => {
    expect(animationRows(current, 0)).toEqual([
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15, 16],
    ]);
    expect(animationRows(current, 1)).toEqual([[100, 101, 102]]);
    expect(animationRows(current, 2)).toEqual([
      [200, 201, 202],
      [203, 204],
    ]);
  });

  test('still reads the legacy markup (four bare frames)', () => {
    const legacy = doc(ANIM_D.map((d, n) => frameSvg(n, d)).join(''));
    expect(animationRows(legacy, 3)).toEqual([[30, 31, 32]]);
  });

  test('names the missing frame instead of reporting a row index', () => {
    const noFrames = doc('<div id="loading-x-anim-svgs"></div>', decoyCss);
    const error = (() => {
      try {
        animationRows(noFrames, 2);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(AnimationFrameNotFoundError);
    expect((error as Error).message).toContain('loading-x-anim-2');
    expect((error as Error).message).toContain('loading-x-anim-css');
  });

  test('reports a frame without animation path data', () => {
    const bare = doc('<svg id="loading-x-anim-1"><g><path d="M0 0" /></g></svg>');
    expect(() => animationRows(bare, 1)).toThrow(AnimationFrameDataError);
  });
});

describe('isUsableShell', () => {
  const ENTRY_TAG =
    '<script src="https://abs.twimg.com/x-web/x-web/entry-client-logged-out-Ab12.js"></script>';
  const KEY = '<meta name="twitter-site-verification" content="k"/>';

  test('an x-web shell with numbered frames is usable', () => {
    expect(isUsableShell(`${KEY}${ENTRY_TAG}<svg id="loading-x-anim-0"></svg>`)).toBe(true);
  });

  test('the css/wrapper decoys alone do not count as frames', () => {
    expect(
      isUsableShell(
        `${KEY}${ENTRY_TAG}<style id="loading-x-anim-css"></style><div id="loading-x-anim-svgs"></div>`,
      ),
    ).toBe(false);
  });
});
