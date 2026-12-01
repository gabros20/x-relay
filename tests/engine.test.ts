import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cookies } from '../src/engine/auth.ts';
import type { ClientResult } from '../src/engine/client.ts';
import { type EngineClient, EngineError, createEngine } from '../src/engine/index.ts';
import { type MutationBody, OPS, type OpName } from '../src/engine/ops.ts';
import type { ArchiveTweet } from '../src/types.ts';

const cookies: Cookies = { authToken: 'a', ct0: 'b' };

// A synthetic search/timeline GraphQL response with N tweet entries + a bottom cursor.
function timeline(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'alice', name: 'Alice' },
                  legacy: {},
                },
              },
            },
            legacy: { full_text: `tweet ${id}`, favorite_count: 1 },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      search_by_raw_query: {
        search_timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] } },
      },
    },
  };
}

/**
 * A synthetic TweetDetail conversation page: one entry per id plus an optional
 * bottom cursor. `replyCounts` claims `legacy.reply_count` on specific ids so a
 * fixture can assert the claimed-vs-returned gap.
 */
function conversation(
  ids: string[],
  cursor?: string,
  replyCounts: Record<string, number> = {},
): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'alice', name: 'Alice' },
                  legacy: {},
                },
              },
            },
            legacy: {
              full_text: `tweet ${id}`,
              ...(replyCounts[id] !== undefined ? { reply_count: replyCounts[id] } : {}),
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [{ type: 'TimelineAddEntries', entries }],
      },
    },
  };
}

/** A fake client that serves canned values, keyed by the cursor variable. */
function fakeClient(byCursor: Record<string, unknown>, log?: { ops: string[] }): EngineClient {
  return {
    get: async (op, request) => {
      log?.ops.push(op);
      const cursor = (request.variables as { cursor?: string }).cursor ?? '_start';
      const value = byCursor[cursor];
      if (value === undefined)
        return { ok: false, error: { code: 'FETCH_FAILED', message: 'no canned page' } };
      return { ok: true, value };
    },
  };
}

describe('search', () => {
  test('maps a timeline into a SearchResult and carries the cursor', async () => {
    const client = fakeClient({ _start: timeline(['1', '2'], 'c1') });
    const engine = createEngine({ cookies, client });
    const res = await engine.search('agents', { limit: 2 });
    expect(res.query).toBe('agents');
    expect(res.tweets.map((t) => t.id)).toEqual(['1', '2']);
    expect(res.tweets[0]?.text).toBe('tweet 1');
    expect(res.nextCursor).toBe('c1');
  });

  test('follows cursors across pages until the limit, de-duping by id', async () => {
    const client = fakeClient({
      _start: timeline(['1', '2'], 'c1'),
      c1: timeline(['2', '3', '4'], 'c2'), // '2' repeats — must be de-duped
      c2: timeline(['5'], 'c3'),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.search('agents', { limit: 4 });
    expect(res.tweets.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
  });

  test('stops on a page with no fresh tweets', async () => {
    const client = fakeClient({
      _start: timeline(['1'], 'c1'),
      c1: timeline([], 'c2'),
      c2: timeline([], 'c3'),
      c3: timeline([], 'c4'),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.search('agents', { limit: 50 });
    expect(res.tweets.map((t) => t.id)).toEqual(['1']);
  });

  test('uses the requested product', async () => {
    const log = { ops: [] as string[] };
    const client = fakeClient({ _start: timeline(['1']) }, log);
    const engine = createEngine({ cookies, client });
    const res = await engine.search('agents', { product: 'Latest', limit: 1 });
    expect(res.product).toBe('Latest');
    expect(log.ops).toContain('SearchTimeline');
  });
});

describe('thread', () => {
  test('splits root vs replies by focal id', async () => {
    const value = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-100',
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'Tweet',
                          rest_id: '100',
                          core: {
                            user_results: {
                              result: {
                                rest_id: 'u1',
                                core: { screen_name: 'a', name: 'A' },
                                legacy: {},
                              },
                            },
                          },
                          legacy: { full_text: 'root' },
                        },
                      },
                    },
                  },
                },
                {
                  entryId: 'tweet-101',
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'Tweet',
                          rest_id: '101',
                          core: {
                            user_results: {
                              result: {
                                rest_id: 'u2',
                                core: { screen_name: 'b', name: 'B' },
                                legacy: {},
                              },
                            },
                          },
                          legacy: { full_text: 'reply' },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    };
    const client = fakeClient({ _start: value });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.root.id).toBe('100');
    expect(res.replies.map((t) => t.id)).toEqual(['101']);
  });

  test('follows nextCursor across pages until the conversation is exhausted', async () => {
    const client = fakeClient({
      _start: conversation(['100', '101'], 'c1'),
      c1: conversation(['102', '103'], 'c2'),
      c2: conversation(['104']),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.root.id).toBe('100');
    expect(res.replies.map((t) => t.id)).toEqual(['101', '102', '103', '104']);
    expect(res.nextCursor).toBeUndefined();
  });

  test('stops at the limit and reports truncated with the cursor to resume from', async () => {
    const client = fakeClient({
      _start: conversation(['100', '101'], 'c1'),
      c1: conversation(['102', '103'], 'c2'),
      c2: conversation(['104']),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100', { limit: 2 });
    expect(res.replies.map((t) => t.id)).toEqual(['101', '102']);
    expect(res.truncated).toBe(true);
    expect(res.nextCursor).toBe('c1');
  });

  test('reports returnedCount and the root claimedCount on a healthy thread', async () => {
    const client = fakeClient({
      _start: conversation(['100', '101'], 'c1', { '100': 2 }),
      c1: conversation(['102']),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.returnedCount).toBe(2);
    expect(res.claimedCount).toBe(2);
    expect(res.truncated).toBe(false);
    expect(res.warning).toBeUndefined();
  });

  test('warns when the root claims replies but none came back (issue #4)', async () => {
    const client = fakeClient({
      _start: conversation(['100'], 'c1', { '100': 248 }),
      c1: conversation([]),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.replies).toEqual([]);
    expect(res.returnedCount).toBe(0);
    expect(res.claimedCount).toBe(248);
    expect(res.warning).toContain('248');
  });

  test('de-dupes replies repeated across pages and never lists the focal tweet as a reply', async () => {
    const client = fakeClient({
      _start: conversation(['100', '101'], 'c1'),
      c1: conversation(['100', '101', '102']),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.replies.map((t) => t.id)).toEqual(['101', '102']);
  });

  test('stops instead of looping when a page repeats the cursor it was fetched with', async () => {
    const ops: string[] = [];
    const client = fakeClient(
      {
        _start: conversation(['100', '101'], 'c1'),
        c1: conversation(['102'], 'c1'),
      },
      { ops },
    );
    const engine = createEngine({ cookies, client });
    const res = await engine.thread('100');
    expect(res.replies.map((t) => t.id)).toEqual(['101', '102']);
    expect(ops.length).toBe(2);
  });
});

describe('bookmarks incremental (stopAtId)', () => {
  test('stops at the watermark id and omits the cursor (nothing newer left)', async () => {
    const client = fakeClient({
      _start: timeline(['10', '9', '8'], 'c1'),
      c1: timeline(['7', '6'], 'c2'),
    });
    const engine = createEngine({ cookies, client });
    const res = await engine.bookmarks({ limit: 50, stopAtId: '8' });
    expect(res.tweets.map((t) => t.id)).toEqual(['10', '9']);
    expect(res.nextCursor).toBeUndefined();
  });
});

describe('cold-start resilience', () => {
  // Inject the transaction-id provider: these tests cover the NOT_FOUND retry budget, and the
  // default provider bootstraps from the LIVE x.com shell (network-dependent, and slow now that
  // the bootstrap retries across X's gradual x-web rollout).
  const stubTransaction = async (): Promise<string> => 'test-txid';

  test('retries a transient NOT_FOUND (refresh + backoff) then succeeds', async () => {
    let calls = 0;
    const client: EngineClient = {
      get: async () => {
        calls += 1;
        if (calls <= 2)
          return { ok: false, error: { code: 'NOT_FOUND', status: 404, message: 'x' } };
        return { ok: true, value: timeline(['1']) };
      },
    };
    const engine = createEngine({
      cookies,
      client,
      transaction: stubTransaction,
      sleep: async () => {},
    });
    const res = await engine.search('x', { limit: 1 });
    expect(res.tweets.map((t) => t.id)).toEqual(['1']);
    expect(calls).toBe(3);
  });

  test('gives up after the NOT_FOUND retry budget', async () => {
    const client: EngineClient = {
      get: async () => ({ ok: false, error: { code: 'NOT_FOUND', status: 404, message: 'x' } }),
    };
    const engine = createEngine({
      cookies,
      client,
      transaction: stubTransaction,
      sleep: async () => {},
    });
    await expect(engine.search('x', { limit: 1 })).rejects.toThrow(EngineError);
  });
});

describe('errors', () => {
  test('throws EngineError carrying the client error code', async () => {
    const client: EngineClient = {
      get: async () => ({ ok: false, error: { code: 'AUTH_FAILED', message: 'bad cookies' } }),
    };
    const engine = createEngine({ cookies, client });
    await expect(engine.search('x', { limit: 1 })).rejects.toThrow(EngineError);
  });
});

describe('communities', () => {
  test('community() maps the feed timeline into a TweetPage', async () => {
    const client = fakeClient({ _start: timeline(['11', '12'], 'cc') });
    const engine = createEngine({ cookies, client });
    const res = await engine.community('149', { limit: 2 });
    expect(res.tweets.map((t) => t.id)).toEqual(['11', '12']);
    expect(res.nextCursor).toBe('cc');
  });

  test('communityInfo() normalizes the community result', async () => {
    const communityJson = {
      data: {
        communityResults: {
          result: { id_str: '149', name: 'Build in Public', member_count: 9 },
        },
      },
    };
    const client = fakeClient({ _start: communityJson });
    const engine = createEngine({ cookies, client });
    const info = await engine.communityInfo('149');
    expect(info?.name).toBe('Build in Public');
    expect(info?.memberCount).toBe(9);
    expect(info?.url).toBe('https://x.com/i/communities/149');
  });
});

describe('account pool rotation', () => {
  /** A one-shot client that fails with `code` until exhausted, then serves `value`. */
  function laneClient(
    code: string | null,
    value: unknown,
    log: string[],
    name: string,
  ): EngineClient {
    return {
      get: async () => {
        log.push(name);
        if (code !== null) return { ok: false, error: { code, message: name } };
        return { ok: true, value };
      },
    };
  }

  test('rotates to the next lane on RATE_LIMITED and returns its result', async () => {
    const log: string[] = [];
    const clients = [
      laneClient('RATE_LIMITED', null, log, 'a'),
      laneClient(null, timeline(['9']), log, 'b'),
    ];
    const engine = createEngine({ cookies, clients, sleep: async () => {} });
    const res = await engine.search('x', { limit: 1 });
    expect(res.tweets.map((t) => t.id)).toEqual(['9']);
    expect(log).toEqual(['a', 'b']);
  });

  test('rotates on AUTH_FAILED (an expired account) to a healthy one', async () => {
    const log: string[] = [];
    const clients = [
      laneClient('AUTH_FAILED', null, log, 'a'),
      laneClient(null, timeline(['7']), log, 'b'),
    ];
    const engine = createEngine({ cookies, clients, sleep: async () => {} });
    const res = await engine.search('x', { limit: 1 });
    expect(res.tweets.map((t) => t.id)).toEqual(['7']);
  });

  test('throws when every lane is rate-limited', async () => {
    const log: string[] = [];
    const clients = [
      laneClient('RATE_LIMITED', null, log, 'a'),
      laneClient('RATE_LIMITED', null, log, 'b'),
    ];
    const engine = createEngine({ cookies, clients, sleep: async () => {} });
    await expect(engine.search('x', { limit: 1 })).rejects.toThrow(EngineError);
    expect(log).toEqual(['a', 'b']);
  });

  test('does not rotate on a non-throttle error (fails fast on the first lane)', async () => {
    const log: string[] = [];
    const clients = [
      laneClient('FETCH_FAILED', null, log, 'a'),
      laneClient(null, timeline(['1']), log, 'b'),
    ];
    const engine = createEngine({ cookies, clients, sleep: async () => {} });
    await expect(engine.search('x', { limit: 1 })).rejects.toThrow(EngineError);
    expect(log).toEqual(['a']);
  });
});

// ── archiveBookmarks fixtures ────────────────────────────────────────────────

/**
 * A rich bookmark timeline page with photo media and createdAt set.
 * Entry ids use the 'tweet-' prefix so parseTimeline picks them up.
 */
function richBookmarkPage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'bob', name: 'Bob' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `bookmark tweet ${id}`,
              favorite_count: 5,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 1200, height: 675 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      bookmark_timeline_v2: {
        timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] },
      },
    },
  };
}

// ── archiveUserPosts / archiveMyPosts fixtures ───────────────────────────────

/** A synthetic UserByScreenName response returning a user with the given id and handle. */
function userByScreenNameResponse(userId: string, handle: string): unknown {
  return {
    data: {
      user: {
        result: {
          __typename: 'User',
          rest_id: userId,
          core: { screen_name: handle, name: handle },
          legacy: {},
        },
      },
    },
  };
}

/**
 * A rich user-timeline page (works for both UserTweets and UserTweetsAndReplies).
 * Structurally identical to richBookmarkPage but wrapped in a user_result envelope
 * that parseTimeline still finds via findDict('instructions').
 */
function richUserTimelinePage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'alice', name: 'Alice' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `user tweet ${id}`,
              favorite_count: 3,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 800, height: 600 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      user: {
        result: {
          timeline_v2: {
            timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] },
          },
        },
      },
    },
  };
}

/**
 * A fake client that serves different canned responses based on op name.
 * - opPages: map of op name → (cursor → value)
 */
function fakeClientByOp(opPages: Record<string, Record<string, unknown>>): EngineClient {
  const log: string[] = [];
  const client: EngineClient & { log: string[] } = {
    log,
    get: async (op, request) => {
      log.push(op);
      const pages = opPages[op] ?? {};
      const cursor = (request.variables as { cursor?: string }).cursor ?? '_start';
      const value = pages[cursor];
      if (value === undefined)
        return {
          ok: false,
          error: { code: 'FETCH_FAILED', message: `no canned page for op=${op} cursor=${cursor}` },
        };
      return { ok: true, value };
    },
  };
  return client;
}

describe('archiveUserPosts', () => {
  test('returns rich ArchiveTweet[] for a user timeline', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      UserTweets: { _start: richUserTimelinePage(['500', '400']) },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results: ArchiveTweet[] = await engine.archiveUserPosts(handle);
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('500');
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
    expect(results[0]?.media?.[0]?.url).toMatch(/500\.jpg/);
  });

  test('with --replies uses the UserTweetsAndReplies op', async () => {
    const userId = '42';
    const handle = 'alice';
    const loggedOps: string[] = [];
    const baseClient = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      UserTweetsAndReplies: { _start: richUserTimelinePage(['600']) },
    });
    // Wrap to capture ops
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveUserPosts(handle, { replies: true });
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe('600');
    expect(loggedOps).toContain('UserTweetsAndReplies');
    expect(loggedOps).not.toContain('UserTweets');
  });

  test('throws NOT_FOUND when user handle does not exist', async () => {
    const client = fakeClientByOp({
      UserByScreenName: {
        _start: { data: { user: { result: { __typename: 'UserUnavailable' } } } },
      },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.archiveUserPosts('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('membership stop halts after tolerance consecutive known ids', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      UserTweets: {
        _start: richUserTimelinePage(['10', '9', '8'], 'c1'),
        c1: richUserTimelinePage(['7', '6', '5'], 'c2'),
        c2: richUserTimelinePage(['4', '3', '2'], 'c3'),
      },
    });
    const knownIds = new Set(['7', '6', '5', '4', '3', '2', '1']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveUserPosts(handle, { knownIds });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });
});

describe('archiveMyPosts', () => {
  test('resolves handle via me() and delegates to archiveUserPosts', async () => {
    const userId = '99';
    const handle = 'myself';
    // Provide a fake fetchImpl that serves /1.1/account/settings.json.
    // Also provide a no-op transaction provider so the ClientTransaction init
    // (which fetches the X homepage) is bypassed entirely.
    const settingsResponse = JSON.stringify({ screen_name: handle });
    const fakeFetch = async (url: string | URL | Request): Promise<Response> => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('/1.1/account/settings.json')) {
        return new Response(settingsResponse, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      UserTweets: { _start: richUserTimelinePage(['700', '800']) },
    });
    const engine = createEngine({
      cookies,
      client,
      sleep: async () => {},
      fetchImpl: fakeFetch as typeof fetch,
      transaction: async () => 'fake-txid',
    });
    const results: ArchiveTweet[] = await engine.archiveMyPosts();
    expect(results).toHaveLength(2);
    expect(results.map((t) => t.id)).toEqual(['700', '800']);
  });

  test('throws INVALID_INPUT when me() returns null', async () => {
    // Use a fetchImpl that always fails for the settings endpoint, and a no-op
    // transaction provider to prevent homepage fetching.
    const fakeFetch = async (): Promise<Response> => new Response('error', { status: 500 });
    const client = fakeClientByOp({});
    const engine = createEngine({
      cookies,
      client,
      sleep: async () => {},
      fetchImpl: fakeFetch as typeof fetch,
      transaction: async () => 'fake-txid',
    });
    await expect(engine.archiveMyPosts()).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

// Issue #6: a failed transaction-id init made whoami() return null, so doctor
// reported "not logged in?" while the real cause was the signer bootstrap.
describe('whoami', () => {
  const settingsFetch =
    (status: number, body: unknown = { screen_name: 'myself' }) =>
    async (): Promise<Response> =>
      new Response(JSON.stringify(body), { status });

  test('surfaces a transaction-id init failure instead of reporting logged out', async () => {
    const engine = createEngine({
      cookies,
      client: fakeClientByOp({}),
      sleep: async () => {},
      fetchImpl: settingsFetch(200) as unknown as typeof fetch,
      transaction: async () => {
        throw Object.assign(new Error('Unable to resolve the X ondemand chunk URL.'), {
          code: 'ONDEMAND_FILE_URL_RESOLUTION_ERROR',
        });
      },
    });
    const error = await engine.whoami().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).message).toContain('ONDEMAND_FILE_URL_RESOLUTION_ERROR');
  });

  test('does not memoize a failure: the next call retries', async () => {
    let attempts = 0;
    const engine = createEngine({
      cookies,
      client: fakeClientByOp({
        UserByScreenName: { _start: userByScreenNameResponse('9', 'myself') },
      }),
      sleep: async () => {},
      fetchImpl: settingsFetch(200) as unknown as typeof fetch,
      transaction: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient bootstrap failure');
        return 'fake-txid';
      },
    });
    await expect(engine.whoami()).rejects.toBeInstanceOf(EngineError);
    const profile = await engine.whoami();
    expect(profile?.handle).toBe('myself');
  });

  // Issue #7: X answers 404 (code 34) to a rejected transaction id, so a signer
  // drift read as "not logged in". Refresh + retry like other requests, then fail loud.
  test('a 404 (rejected transaction id) retries with a fresh signer, then reports it', async () => {
    let txids = 0;
    const engine = createEngine({
      cookies,
      client: fakeClientByOp({}),
      sleep: async () => {},
      fetchImpl: settingsFetch(404, { errors: [{ code: 34 }] }) as unknown as typeof fetch,
      transaction: async () => {
        txids += 1;
        return `txid-${txids}`;
      },
    });
    const error = await engine.whoami().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('NOT_FOUND');
    expect((error as EngineError).message).toContain('transaction id');
    expect(txids).toBe(3); // first try + MAX_NOTFOUND_RETRIES
  });

  test('a 404 that clears on retry resolves the handle', async () => {
    let calls = 0;
    const engine = createEngine({
      cookies,
      client: fakeClientByOp({
        UserByScreenName: { _start: userByScreenNameResponse('9', 'myself') },
      }),
      sleep: async () => {},
      fetchImpl: (async () => {
        calls += 1;
        return calls === 1
          ? new Response('{}', { status: 404 })
          : new Response(JSON.stringify({ screen_name: 'myself' }), { status: 200 });
      }) as unknown as typeof fetch,
      transaction: async () => 'fake-txid',
    });
    expect((await engine.whoami())?.handle).toBe('myself');
  });

  test('returns null when X rejects the session (logged out)', async () => {
    const engine = createEngine({
      cookies,
      client: fakeClientByOp({}),
      sleep: async () => {},
      fetchImpl: settingsFetch(401, { errors: [] }) as unknown as typeof fetch,
      transaction: async () => 'fake-txid',
    });
    expect(await engine.whoami()).toBeNull();
  });
});

// The default transaction provider bootstraps from x.com; a failed bootstrap must
// not be cached for the life of the process (the MCP server is long-lived).
describe('transaction provider', () => {
  test('re-attempts the bootstrap after a failed init', async () => {
    const homepageFetches: string[] = [];
    const fetchImpl = (async (url: string | URL | Request): Promise<Response> => {
      const u = url.toString();
      if (u.startsWith('https://x.com/')) homepageFetches.push(u);
      return new Response('down', { status: 503, statusText: 'Service Unavailable' });
    }) as unknown as typeof fetch;
    const engine = createEngine({ cookies, sleep: async () => {}, fetchImpl });

    await expect(engine.search('x', { limit: 1 })).rejects.toBeInstanceOf(EngineError);
    const afterFirst = homepageFetches.length;
    expect(afterFirst).toBeGreaterThan(0);
    await expect(engine.search('x', { limit: 1 })).rejects.toBeInstanceOf(EngineError);
    expect(homepageFetches.length).toBeGreaterThan(afterFirst);
  });
});

// ── archiveSearch / archiveList fixtures ─────────────────────────────────────

/**
 * A rich search timeline page for archiveSearch tests.
 * Reuses the search_by_raw_query envelope that parseTimeline finds.
 */
function richSearchPage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'carol', name: 'Carol' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `search tweet ${id}`,
              favorite_count: 7,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 1024, height: 768 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      search_by_raw_query: {
        search_timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] } },
      },
    },
  };
}

/**
 * A rich list timeline page for archiveList tests.
 * Uses the list_latest_tweets_timeline envelope that parseTimeline finds.
 */
function richListPage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'dave', name: 'Dave' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `list tweet ${id}`,
              favorite_count: 4,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 800, height: 600 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      list: {
        tweets_timeline: {
          timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] },
        },
      },
    },
  };
}

describe('archiveSearch', () => {
  test('returns rich ArchiveTweet[] with media and createdAtISO', async () => {
    const client = fakeClient({ _start: richSearchPage(['501', '502']) });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results: ArchiveTweet[] = await engine.archiveSearch('AI agents');
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('501');
    expect(results[0]?.text).toBe('search tweet 501');
    expect(results[0]?.media?.[0]?.url).toMatch(/501\.jpg/);
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
  });

  test('uses the SearchTimeline op with the query', async () => {
    const log = { ops: [] as string[] };
    const client = fakeClient({ _start: richSearchPage(['1']) }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.archiveSearch('AI agents');
    expect(log.ops).toContain('SearchTimeline');
  });

  test('respects limit option', async () => {
    const client = fakeClient({
      _start: richSearchPage(['10', '9', '8', '7', '6'], 'c1'),
      c1: richSearchPage(['5', '4', '3']),
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveSearch('AI', { limit: 3 });
    expect(results).toHaveLength(3);
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('does NOT do membership-stop even when knownIds provided (search reorders)', async () => {
    // All page-1 ids are "known" — a regular membership-stop would halt immediately.
    // archiveSearch must ignore knownIds and collect everything.
    const client = fakeClient({
      _start: richSearchPage(['7', '8', '9'], 'c1'),
      c1: richSearchPage(['10', '11', '12']),
    });
    const knownIds = new Set(['7', '8', '9']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveSearch('AI', { knownIds });
    // All 6 tweets collected — membership stop was NOT applied
    expect(results.map((t) => t.id)).toEqual(['7', '8', '9', '10', '11', '12']);
  });

  test('accepts product option', async () => {
    const log = { ops: [] as string[] };
    const client = fakeClient({ _start: richSearchPage(['1']) }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveSearch('AI', { product: 'Latest' });
    expect(results).toHaveLength(1);
    expect(log.ops).toContain('SearchTimeline');
  });
});

describe('archiveList', () => {
  test('returns rich ArchiveTweet[] with media and createdAtISO', async () => {
    const client = fakeClient({ _start: richListPage(['601', '602']) });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results: ArchiveTweet[] = await engine.archiveList('mylist123');
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('601');
    expect(results[0]?.text).toBe('list tweet 601');
    expect(results[0]?.media?.[0]?.url).toMatch(/601\.jpg/);
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
  });

  test('uses the ListLatestTweetsTimeline op', async () => {
    const log = { ops: [] as string[] };
    const client = fakeClient({ _start: richListPage(['1']) }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.archiveList('mylist123');
    expect(log.ops).toContain('ListLatestTweetsTimeline');
  });

  test('supports incremental membership-stop (list IS id-ordered)', async () => {
    const client = fakeClient({
      _start: richListPage(['10', '9', '8'], 'c1'),
      c1: richListPage(['7', '6', '5'], 'c2'),
      c2: richListPage(['4', '3', '2'], 'c3'),
    });
    const knownIds = new Set(['7', '6', '5', '4', '3', '2', '1']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveList('mylist123', { knownIds });
    // page 1 (10, 9, 8) all fresh — collected; page 2 (7, 6, 5) all known → tolerance=3 triggers
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('full mode bypasses membership-stop', async () => {
    const client = fakeClient({
      _start: richListPage(['10', '9', '8'], 'c1'),
      c1: richListPage(['7', '6', '5']),
    });
    const knownIds = new Set(['10', '9', '8', '7', '6', '5']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveList('mylist123', { knownIds, full: true });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8', '7', '6', '5']);
  });

  test('respects limit option', async () => {
    const client = fakeClient({
      _start: richListPage(['10', '9', '8', '7', '6'], 'c1'),
      c1: richListPage(['5', '4', '3']),
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveList('mylist123', { limit: 3 });
    expect(results).toHaveLength(3);
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });
});

// ── likes / archiveLikes fixtures ─────────────────────────────────────────────

/**
 * A rich user-likes timeline page (structurally identical to richUserTimelinePage
 * since Likes and UserTweets share the same user result envelope).
 */
function richLikesPage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'alice', name: 'Alice' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `liked tweet ${id}`,
              favorite_count: 10,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 800, height: 600 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      user: {
        result: {
          timeline_v2: {
            timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] },
          },
        },
      },
    },
  };
}

describe('likes (research)', () => {
  test('returns a slim TweetPage for a user', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: { _start: richLikesPage(['300', '200'], 'c1') },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const page = await engine.likes(handle, { limit: 2 });
    expect(page.tweets.map((t) => t.id)).toEqual(['300', '200']);
    expect(page.nextCursor).toBe('c1');
  });

  test('uses the Likes op', async () => {
    const userId = '42';
    const handle = 'alice';
    const loggedOps: string[] = [];
    const baseClient = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: { _start: richLikesPage(['1']) },
    });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.likes(handle);
    expect(loggedOps).toContain('Likes');
    expect(loggedOps).not.toContain('UserTweets');
  });

  test('throws NOT_FOUND when user handle does not exist', async () => {
    const client = fakeClientByOp({
      UserByScreenName: {
        _start: { data: { user: { result: { __typename: 'UserUnavailable' } } } },
      },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.likes('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('archiveLikes', () => {
  test('returns rich ArchiveTweet[] with media and createdAtISO', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: { _start: richLikesPage(['700', '600']) },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveLikes(handle);
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('700');
    expect(results[0]?.text).toBe('liked tweet 700');
    expect(results[0]?.media?.[0]?.url).toMatch(/700\.jpg/);
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
  });

  test('uses the Likes op', async () => {
    const userId = '42';
    const handle = 'alice';
    const loggedOps: string[] = [];
    const baseClient = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: { _start: richLikesPage(['1']) },
    });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.archiveLikes(handle);
    expect(loggedOps).toContain('Likes');
  });

  test('throws NOT_FOUND when user handle does not exist', async () => {
    const client = fakeClientByOp({
      UserByScreenName: {
        _start: { data: { user: { result: { __typename: 'UserUnavailable' } } } },
      },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.archiveLikes('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('membership stop halts after tolerance consecutive known ids', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: {
        _start: richLikesPage(['10', '9', '8'], 'c1'),
        c1: richLikesPage(['7', '6', '5'], 'c2'),
        c2: richLikesPage(['4', '3', '2'], 'c3'),
      },
    });
    const knownIds = new Set(['7', '6', '5', '4', '3', '2', '1']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveLikes(handle, { knownIds });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('full mode bypasses membership-stop', async () => {
    const userId = '42';
    const handle = 'alice';
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
      Likes: {
        _start: richLikesPage(['10', '9', '8'], 'c1'),
        c1: richLikesPage(['7', '6', '5']),
      },
    });
    const knownIds = new Set(['10', '9', '8', '7', '6', '5']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveLikes(handle, { knownIds, full: true });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8', '7', '6', '5']);
  });
});

// ── feed / archiveFeed fixtures ───────────────────────────────────────────────

/**
 * A synthetic home timeline page. Uses the search_by_raw_query envelope shape
 * (parseTimeline finds instructions anywhere in the value via findDict), so the
 * same richSearchPage factory works for feed pages — both point at the same
 * TimelineAddEntries instruction structure.
 */
function richFeedPage(ids: string[], cursor?: string): unknown {
  const entries: unknown[] = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: 'Tweet',
            rest_id: id,
            core: {
              user_results: {
                result: {
                  __typename: 'User',
                  rest_id: `u${id}`,
                  core: { screen_name: 'eve', name: 'Eve' },
                  legacy: {
                    profile_image_url_https: `https://pbs.twimg.com/profile_images/${id}/photo.jpg`,
                  },
                },
              },
            },
            legacy: {
              full_text: `feed tweet ${id}`,
              favorite_count: 2,
              created_at: 'Wed Jun 10 16:06:30 +0000 2026',
              extended_entities: {
                media: [
                  {
                    type: 'photo',
                    media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
                    original_info: { width: 1024, height: 768 },
                  },
                ],
              },
            },
          },
        },
      },
    },
  }));
  if (cursor !== undefined) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: 'Bottom', value: cursor },
    });
  }
  return {
    data: {
      home: {
        home_timeline_urt: {
          instructions: [{ type: 'TimelineAddEntries', entries }],
        },
      },
    },
  };
}

describe('feed (research)', () => {
  test('returns a slim TweetPage from the for-you timeline (HomeTimeline op)', async () => {
    const loggedOps: string[] = [];
    const baseClient = fakeClient({ _start: richFeedPage(['801', '802'], 'c1') });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const page = await engine.feed({ limit: 2 });
    expect(page.tweets.map((t) => t.id)).toEqual(['801', '802']);
    expect(page.nextCursor).toBe('c1');
    expect(loggedOps).toContain('HomeTimeline');
    expect(loggedOps).not.toContain('HomeLatestTimeline');
  });

  test('following:true selects the HomeLatestTimeline op', async () => {
    const loggedOps: string[] = [];
    const baseClient = fakeClient({ _start: richFeedPage(['901']) });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const page = await engine.feed({ following: true, limit: 1 });
    expect(page.tweets.map((t) => t.id)).toEqual(['901']);
    expect(loggedOps).toContain('HomeLatestTimeline');
    expect(loggedOps).not.toContain('HomeTimeline');
  });

  test('follows cursors until limit', async () => {
    const client = fakeClient({
      _start: richFeedPage(['10', '9'], 'c1'),
      c1: richFeedPage(['8', '7'], 'c2'),
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const page = await engine.feed({ limit: 3 });
    expect(page.tweets.map((t) => t.id)).toEqual(['10', '9', '8']);
  });
});

describe('archiveFeed', () => {
  test('returns rich ArchiveTweet[] with media and createdAtISO', async () => {
    const client = fakeClient({ _start: richFeedPage(['901', '902']) });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results: ArchiveTweet[] = await engine.archiveFeed();
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('901');
    expect(results[0]?.text).toBe('feed tweet 901');
    expect(results[0]?.media?.[0]?.url).toMatch(/901\.jpg/);
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
  });

  test('following:true uses HomeLatestTimeline op', async () => {
    const loggedOps: string[] = [];
    const baseClient = fakeClient({ _start: richFeedPage(['1']) });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.archiveFeed({ following: true });
    expect(loggedOps).toContain('HomeLatestTimeline');
    expect(loggedOps).not.toContain('HomeTimeline');
  });

  test('does NOT do membership-stop even when knownIds provided (feed reorders like search)', async () => {
    // All page-1 ids are "known" — a normal membership-stop would halt immediately.
    // archiveFeed must ignore knownIds (always-full approach like archiveSearch).
    const client = fakeClient({
      _start: richFeedPage(['7', '8', '9'], 'c1'),
      c1: richFeedPage(['10', '11', '12']),
    });
    const knownIds = new Set(['7', '8', '9']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveFeed({ knownIds });
    // All 6 tweets collected — membership stop was NOT applied
    expect(results.map((t) => t.id)).toEqual(['7', '8', '9', '10', '11', '12']);
  });

  test('respects limit option', async () => {
    const client = fakeClient({
      _start: richFeedPage(['10', '9', '8', '7', '6'], 'c1'),
      c1: richFeedPage(['5', '4', '3']),
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveFeed({ limit: 3 });
    expect(results).toHaveLength(3);
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });
});

describe('archiveBookmarks', () => {
  test('returns rich ArchiveTweet[] with media url and createdAtISO set', async () => {
    const client = fakeClient({ _start: richBookmarkPage(['100', '200']) });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results: ArchiveTweet[] = await engine.archiveBookmarks();
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('100');
    // media url populated from rich parse
    expect(results[0]?.media).toBeDefined();
    expect(results[0]?.media?.[0]?.url).toMatch(/100\.jpg/);
    // createdAtISO derived from createdAt
    expect(results[0]?.createdAtISO).toBe('2026-06-10T16:06:30+00:00');
  });

  test('membership stop halts after tolerance consecutive known ids', async () => {
    // page 1: ids 10,9,8 — page 2: ids 7,6,5 — all of page 2 are known
    const client = fakeClient({
      _start: richBookmarkPage(['10', '9', '8'], 'c1'),
      c1: richBookmarkPage(['7', '6', '5'], 'c2'),
      c2: richBookmarkPage(['4', '3', '2'], 'c3'),
    });
    // knownIds covers 7,6,5 so after 3 consecutive known ids on page 2 we stop
    const knownIds = new Set(['7', '6', '5', '4', '3', '2', '1']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarks({ knownIds });
    // Only page 1 tweets (10, 9, 8) should be returned — none of them are known
    // tolerance=3 triggers at the end of page 2 (all 3 known)
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('full mode pages through ignoring knownIds', async () => {
    const client = fakeClient({
      _start: richBookmarkPage(['10', '9', '8'], 'c1'),
      c1: richBookmarkPage(['7', '6', '5']),
    });
    // Even though all ids are "known", full mode ignores knownIds
    const knownIds = new Set(['10', '9', '8', '7', '6', '5']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarks({ knownIds, full: true });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8', '7', '6', '5']);
  });

  test('respects limit option', async () => {
    const client = fakeClient({
      _start: richBookmarkPage(['10', '9', '8', '7', '6'], 'c1'),
      c1: richBookmarkPage(['5', '4', '3']),
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarks({ limit: 3 });
    expect(results).toHaveLength(3);
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });
});

// ── helpers for bookmark folder tests ────────────────────────────────────────

function folderSlice(folders: Array<{ id: string; name: string }>, nextCursor?: string): unknown {
  const slice_info: Record<string, unknown> = {};
  if (nextCursor !== undefined) slice_info.next_cursor = nextCursor;
  return {
    data: {
      viewer: {
        user_results: {
          result: {
            bookmark_collections_slice: {
              items: folders,
              slice_info,
            },
          },
        },
      },
    },
  };
}

// ── bookmarkFolders ───────────────────────────────────────────────────────────

describe('bookmarkFolders', () => {
  test('returns a flat list of folders from a single-page response', async () => {
    const client = fakeClient({
      _start: folderSlice([
        { id: 'f1', name: 'AI Papers' },
        { id: 'f2', name: 'Dev Tools' },
      ]),
    });
    const engine = createEngine({ cookies, client });
    const folders = await engine.bookmarkFolders();
    expect(folders).toEqual([
      { id: 'f1', name: 'AI Papers' },
      { id: 'f2', name: 'Dev Tools' },
    ]);
  });

  test('paginates across multiple pages via slice_info.next_cursor', async () => {
    const client = fakeClient({
      _start: folderSlice([{ id: 'f1', name: 'Folder A' }], 'cursor-page2'),
      'cursor-page2': folderSlice([{ id: 'f2', name: 'Folder B' }]),
    });
    const engine = createEngine({ cookies, client });
    const folders = await engine.bookmarkFolders();
    expect(folders.map((f) => f.id)).toEqual(['f1', 'f2']);
  });

  test('returns [] when the response has no bookmark_collections_slice', async () => {
    const client = fakeClient({ _start: { data: {} } });
    const engine = createEngine({ cookies, client });
    const folders = await engine.bookmarkFolders();
    expect(folders).toEqual([]);
  });

  test('stops paginating when next_cursor is absent (last page)', async () => {
    const client = fakeClient({
      _start: folderSlice([{ id: 'f1', name: 'Solo' }]),
    });
    const engine = createEngine({ cookies, client });
    const folders = await engine.bookmarkFolders();
    expect(folders).toHaveLength(1);
  });
});

// ── folderTimeline ────────────────────────────────────────────────────────────

describe('folderTimeline', () => {
  test('returns a TweetPage from the bookmark folder timeline', async () => {
    const client = fakeClient({ _start: timeline(['10', '9', '8']) });
    const engine = createEngine({ cookies, client });
    const page = await engine.folderTimeline('folder-abc');
    expect(page.tweets.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('respects limit option', async () => {
    const client = fakeClient({
      _start: timeline(['10', '9', '8', '7', '6'], 'c1'),
      c1: timeline(['5', '4', '3']),
    });
    const engine = createEngine({ cookies, client });
    const page = await engine.folderTimeline('folder-abc', { limit: 2 });
    expect(page.tweets).toHaveLength(2);
    expect(page.tweets.map((t) => t.id)).toEqual(['10', '9']);
  });

  test('uses BookmarkFolderTimeline op', async () => {
    const loggedOps: string[] = [];
    const baseClient = fakeClient({ _start: timeline(['1']) });
    const client: EngineClient = {
      get: async (op, req) => {
        loggedOps.push(op);
        return baseClient.get(op, req);
      },
    };
    const engine = createEngine({ cookies, client });
    await engine.folderTimeline('folder-xyz');
    expect(loggedOps).toContain('BookmarkFolderTimeline');
  });
});

// ── archiveBookmarkFolder ────────────────────────────────────────────────────

describe('archiveBookmarkFolder', () => {
  test('returns ArchiveTweet[] from the folder timeline (rich parse)', async () => {
    const client = fakeClient({ _start: richBookmarkPage(['10', '9', '8']) });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarkFolder('folder-abc');
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('incremental run: membership-stop triggers after consecutive known ids', async () => {
    const client = fakeClient({
      _start: richBookmarkPage(['10', '9', '8'], 'c1'),
      c1: richBookmarkPage(['7', '6', '5']),
    });
    const knownIds = new Set(['7', '6', '5']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarkFolder('folder-abc', { knownIds });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8']);
  });

  test('full mode collects all tweets ignoring knownIds', async () => {
    const client = fakeClient({
      _start: richBookmarkPage(['10', '9', '8'], 'c1'),
      c1: richBookmarkPage(['7', '6', '5']),
    });
    const knownIds = new Set(['10', '9', '8', '7', '6', '5']);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const results = await engine.archiveBookmarkFolder('folder-abc', { knownIds, full: true });
    expect(results.map((t) => t.id)).toEqual(['10', '9', '8', '7', '6', '5']);
  });
});

describe('mutate (write plumbing)', () => {
  /** A client whose post() records the call and returns a canned result. */
  function postClient(result: ClientResult, log?: Array<{ op: string; body: MutationBody }>) {
    return {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (op: OpName, body: MutationBody) => {
        log?.push({ op, body });
        return result;
      },
    };
  }

  test('calls client.post, applies the (injected) write-delay, returns data', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const sleeps: number[] = [];
    const client = postClient({ ok: true, value: { data: { favorite_tweet: 'Done' } } }, log);
    const engine = createEngine({
      cookies,
      client,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const data = await engine.mutate('FavoriteTweet', { tweet_id: '20' });

    // mutate unwraps the GraphQL `data` envelope for its callers (T8–T10).
    expect(data).toEqual({ favorite_tweet: 'Done' });
    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('FavoriteTweet');
    expect(log[0]?.body).toEqual({
      variables: { tweet_id: '20' },
      queryId: OPS.FavoriteTweet.queryId,
    });
    // The write-delay was applied at least once.
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
  });

  test('throws EngineError mapping the client error code on failure', async () => {
    const client = postClient({ ok: false, error: { code: 'AUTH_FAILED', message: 'bad csrf' } });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.mutate('DeleteTweet', { tweet_id: '1' })).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });
  });

  test('maps an already-performed / duplicate error in the response to ALREADY_DONE', async () => {
    // X returns 200 with an errors[] for a duplicate favorite ("already favorited").
    const client = postClient({
      ok: true,
      value: { errors: [{ code: 139, message: 'You have already favorited this Tweet.' }] },
    });
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.mutate('FavoriteTweet', { tweet_id: '1' })).rejects.toMatchObject({
      code: 'ALREADY_DONE',
    });
  });

  test('withFeatures attaches the FEATURES blob to the posted body', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await engine.mutate('CreateTweet', { tweet_text: 'hi' }, { withFeatures: true });
    expect(log[0]?.body.features).toBeDefined();
  });
});

// ── engine.uploadMedia ────────────────────────────────────────────────────────

describe('engine.uploadMedia', () => {
  /** Creates a temporary image file with dummy bytes. Returns { path, dir } for cleanup. */
  function makeTmpFile(ext: string, content = 'fake-image-data'): { path: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'xrelay-test-'));
    const path = join(dir, `test.${ext}`);
    writeFileSync(path, Buffer.from(content));
    return { path, dir };
  }

  /** Remove the temp file and its parent dir. */
  function cleanup(path: string, dir: string): void {
    try {
      unlinkSync(path);
    } catch {}
    try {
      rmdirSync(dir);
    } catch {}
  }

  /**
   * Build a fake fetchImpl that drives the INIT→APPEND→FINALIZE upload sequence.
   * Records each call and returns the configured responses.
   * - INIT: form-urlencoded with command=INIT → 200 with media_id_string.
   * - APPEND: FormData body (binary) → 204 No Content.
   * - FINALIZE: form-urlencoded with command=FINALIZE → 200 with media_id_string.
   */
  function makeUploadFetch(mediaId: string): {
    fetchImpl: typeof fetch;
    calls: Array<{ url: string; method?: string; headers?: Record<string, string> }>;
  } {
    const calls: Array<{
      url: string;
      method?: string;
      headers?: Record<string, string>;
    }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      calls.push({
        url: urlStr,
        method: init?.method,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      if (urlStr.includes('upload.twitter.com')) {
        // APPEND sends FormData (not a string body).
        if (init?.body instanceof FormData) {
          return new Response(null, { status: 204 });
        }
        const bodyStr = typeof init?.body === 'string' ? init.body : '';
        if (bodyStr.includes('command=INIT')) {
          return new Response(JSON.stringify({ media_id_string: mediaId }), { status: 200 });
        }
        // FINALIZE
        return new Response(JSON.stringify({ media_id_string: mediaId, processing_info: null }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, calls };
  }

  test('runs INIT→APPEND→FINALIZE against upload.twitter.com and returns media_id_string', async () => {
    const { path, dir } = makeTmpFile('png');
    const mediaId = '1234567890';
    const { fetchImpl, calls } = makeUploadFetch(mediaId);
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      const result = await engine.uploadMedia(path);
      expect(result).toBe(mediaId);
      // All three calls must go to the upload endpoint.
      expect(calls.every((c) => c.url.includes('upload.twitter.com'))).toBe(true);
      // Order: INIT, APPEND, FINALIZE.
      expect(calls).toHaveLength(3);
    } finally {
      cleanup(path, dir);
    }
  });

  test('INIT request carries x-csrf-token from cookies', async () => {
    const { path, dir } = makeTmpFile('jpg');
    const { fetchImpl, calls } = makeUploadFetch('9999');
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      await engine.uploadMedia(path);
      const initCall = calls[0];
      expect(initCall?.headers?.['x-csrf-token']).toBe(cookies.ct0);
    } finally {
      cleanup(path, dir);
    }
  });

  test('throws INVALID_INPUT for unsupported extension', async () => {
    const { path, dir } = makeTmpFile('bmp');
    const { fetchImpl } = makeUploadFetch('1');
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      await expect(engine.uploadMedia(path)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    } finally {
      cleanup(path, dir);
    }
  });

  test('throws MEDIA_UPLOAD_FAILED when INIT returns non-ok', async () => {
    const { path, dir } = makeTmpFile('png');
    const failFetch = (async () => new Response('fail', { status: 500 })) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl: failFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      await expect(engine.uploadMedia(path)).rejects.toMatchObject({
        code: 'MEDIA_UPLOAD_FAILED',
      });
    } finally {
      cleanup(path, dir);
    }
  });

  test('throws MEDIA_UPLOAD_FAILED when APPEND returns non-ok', async () => {
    const { path, dir } = makeTmpFile('png');
    let callCount = 0;
    const failAppendFetch = (async (url: string | URL | Request) => {
      callCount += 1;
      const urlStr = String(url);
      if (urlStr.includes('upload.twitter.com')) {
        // 1st call: INIT — succeed
        if (callCount === 1) {
          return new Response(JSON.stringify({ media_id_string: '42' }), { status: 200 });
        }
        // 2nd call: APPEND — fail
        if (callCount === 2) {
          return new Response('fail', { status: 500 });
        }
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl: failAppendFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      await expect(engine.uploadMedia(path)).rejects.toMatchObject({
        code: 'MEDIA_UPLOAD_FAILED',
      });
    } finally {
      cleanup(path, dir);
    }
  });

  test('throws MEDIA_UPLOAD_FAILED when FINALIZE returns non-ok', async () => {
    const { path, dir } = makeTmpFile('png');
    let callCount = 0;
    const failFinalizeFetch = (async (url: string | URL | Request) => {
      callCount += 1;
      const urlStr = String(url);
      if (urlStr.includes('upload.twitter.com')) {
        // 1st call: INIT — succeed
        if (callCount === 1) {
          return new Response(JSON.stringify({ media_id_string: '42' }), { status: 200 });
        }
        // 2nd call: APPEND — succeed (204)
        if (callCount === 2) {
          return new Response(null, { status: 204 });
        }
        // 3rd call: FINALIZE — fail
        return new Response('fail', { status: 500 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true as const, value: {} }) },
      fetchImpl: failFinalizeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    try {
      await expect(engine.uploadMedia(path)).rejects.toMatchObject({
        code: 'MEDIA_UPLOAD_FAILED',
      });
    } finally {
      cleanup(path, dir);
    }
  });
});

// ── engine.post() with mediaIds ───────────────────────────────────────────────

describe('engine.post with mediaIds', () => {
  function postClientFor(restId: string, log: Array<{ op: string; body: MutationBody }>) {
    const value = {
      data: {
        create_tweet: { tweet_results: { result: { rest_id: restId } } },
      },
    };
    return {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (op: OpName, body: MutationBody) => {
        log.push({ op, body });
        return { ok: true as const, value };
      },
    };
  }

  test('post with mediaIds populates media_entities in CreateTweet variables', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('42', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.post('With images!', { mediaIds: ['111', '222'] });

    const vars = log[0]?.body.variables as Record<string, unknown>;
    expect(vars.media).toEqual({
      media_entities: [
        { media_id: '111', tagged_users: [] },
        { media_id: '222', tagged_users: [] },
      ],
      possibly_sensitive: false,
    });
  });

  test('post without mediaIds keeps media_entities empty', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('43', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.post('No images');

    const vars = log[0]?.body.variables as Record<string, unknown>;
    expect(vars.media).toEqual({ media_entities: [], possibly_sensitive: false });
  });
});

describe('friendshipAction (v1.1 REST write)', () => {
  test('POSTs the create endpoint form-encoded with the csrf header', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id_str: '44196397', following: true }), { status: 200 });
    }) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true, value: {} }) },
      fetchImpl: fakeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    const data = await engine.friendshipAction('create', '44196397');

    expect((data as { following?: boolean }).following).toBe(true);
    const call = calls[0];
    expect(call).toBeDefined();
    if (call === undefined) throw new Error('no call');
    expect(call.url).toBe('https://x.com/i/api/1.1/friendships/create.json');
    expect(call.init?.method).toBe('POST');
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe(cookies.ct0);
    expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
    const body = String(call.init?.body);
    expect(body).toContain('user_id=44196397');
    expect(body).toContain('include_profile_interstitial_type=1');
  });

  test('destroy targets the destroy endpoint', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ id_str: '1' }), { status: 200 });
    }) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true, value: {} }) },
      fetchImpl: fakeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    await engine.friendshipAction('destroy', '1');
    expect(calls[0]).toBe('https://x.com/i/api/1.1/friendships/destroy.json');
  });

  test('throws EngineError on a non-ok response', async () => {
    const fakeFetch = (async () => new Response('forbidden', { status: 403 })) as typeof fetch;
    const engine = createEngine({
      cookies,
      client: { get: async () => ({ ok: true, value: {} }) },
      fetchImpl: fakeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });
    await expect(engine.friendshipAction('create', '1')).rejects.toThrow(EngineError);
  });
});

// ── engine.post() (CreateTweet write) ────────────────────────────────────────

describe('engine.post (CreateTweet)', () => {
  /** A fake write-capable client that records the posted body and returns a
   * synthetic CreateTweet response with the given rest_id. */
  function postClientFor(restId: string, log: Array<{ op: string; body: MutationBody }>) {
    const value = {
      data: {
        create_tweet: {
          tweet_results: {
            result: { rest_id: restId },
          },
        },
      },
    };
    return {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (op: OpName, body: MutationBody) => {
        log.push({ op, body });
        return { ok: true as const, value };
      },
    };
  }

  test('plain post: builds correct CreateTweet variables and returns {id, url}', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('111222333', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    const result = await engine.post('Hello world!');

    expect(result.id).toBe('111222333');
    expect(result.url).toBe('https://x.com/i/status/111222333');
    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('CreateTweet');
    // Must include FEATURES blob (withFeatures: true)
    expect(log[0]?.body.features).toBeDefined();
    const vars = log[0]?.body.variables as Record<string, unknown>;
    expect(vars.tweet_text).toBe('Hello world!');
    expect(vars.media).toEqual({ media_entities: [], possibly_sensitive: false });
    expect(vars.semantic_annotation_ids).toEqual([]);
    expect(vars.dark_request).toBe(false);
    // No reply or attachment_url for a plain post
    expect(vars.reply).toBeUndefined();
    expect(vars.attachment_url).toBeUndefined();
  });

  test('reply: adds reply variable with in_reply_to_tweet_id', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('444555666', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    const result = await engine.post('Nice thread!', { replyToId: '99988877' });

    expect(result.id).toBe('444555666');
    const vars = log[0]?.body.variables as Record<string, unknown>;
    expect(vars.reply).toEqual({
      in_reply_to_tweet_id: '99988877',
      exclude_reply_user_ids: [],
    });
    expect(vars.attachment_url).toBeUndefined();
  });

  test('quote: adds attachment_url with quoted tweet URL', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('777888999', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    const result = await engine.post('Interesting take', { quoteTweetId: '55544433' });

    expect(result.id).toBe('777888999');
    const vars = log[0]?.body.variables as Record<string, unknown>;
    // twitter-cli parity (client.py:696): /i/status/<id>, no /web segment.
    expect(vars.attachment_url).toBe('https://x.com/i/status/55544433');
    expect(vars.reply).toBeUndefined();
  });

  test('reply takes precedence over quote when both opts are supplied', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = postClientFor('111', log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.post('Both opts', { replyToId: '10', quoteTweetId: '20' });

    const vars = log[0]?.body.variables as Record<string, unknown>;
    expect(vars.reply).toBeDefined();
    expect(vars.attachment_url).toBeUndefined();
  });

  test('extracts id from the nested create_tweet.tweet_results.result.rest_id path', async () => {
    const client = {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (_op: OpName, _body: MutationBody) => ({
        ok: true as const,
        value: {
          data: {
            create_tweet: { tweet_results: { result: { rest_id: '9876543210' } } },
          },
        },
      }),
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    const result = await engine.post('Extract id');
    expect(result.id).toBe('9876543210');
    expect(result.url).toBe('https://x.com/i/status/9876543210');
  });

  test('propagates EngineError when client.post fails', async () => {
    const client = {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (_op: OpName, _body: MutationBody) => ({
        ok: false as const,
        error: { code: 'WRITE_FAILED', message: 'server error' },
      }),
    };
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.post('fail')).rejects.toMatchObject({ code: 'WRITE_FAILED' });
  });
});

// ── engine.like / unlike / bookmark / unbookmark ─────────────────────────────

describe('engine.like / unlike / bookmark / unbookmark', () => {
  /** A write-capable fake that records every post() call. */
  function writeClient(
    result: ClientResult,
    log: Array<{ op: string; body: MutationBody }>,
  ): EngineClient {
    return {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (op: OpName, body: MutationBody) => {
        log.push({ op, body });
        return result;
      },
    };
  }

  test('like sends FavoriteTweet with { tweet_id }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.like('12345');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('FavoriteTweet');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '12345' });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('unlike sends UnfavoriteTweet with { tweet_id, dark_request: false }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.unlike('12345');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('UnfavoriteTweet');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '12345', dark_request: false });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('bookmark sends CreateBookmark with { tweet_id }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.bookmark('99988877');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('CreateBookmark');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '99988877' });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('unbookmark sends DeleteBookmark with { tweet_id }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.unbookmark('99988877');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('DeleteBookmark');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '99988877' });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('like throws ALREADY_DONE when the tweet is already liked (code 139)', async () => {
    const client = writeClient(
      {
        ok: true,
        value: { errors: [{ code: 139, message: 'You have already favorited this Tweet.' }] },
      },
      [],
    );
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.like('1')).rejects.toMatchObject({ code: 'ALREADY_DONE' });
  });

  test('bookmark throws ALREADY_DONE when the tweet is already bookmarked (code 405)', async () => {
    const client = writeClient(
      {
        ok: true,
        value: { errors: [{ code: 405, message: 'already bookmarked' }] },
      },
      [],
    );
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.bookmark('1')).rejects.toMatchObject({ code: 'ALREADY_DONE' });
  });
});

// ── engine.retweet / unretweet / deleteTweet ─────────────────────────────────

describe('engine.retweet / unretweet / deleteTweet', () => {
  /** A write-capable fake that records every post() call. */
  function writeClient(
    result: ClientResult,
    log: Array<{ op: string; body: MutationBody }>,
  ): EngineClient {
    return {
      get: async () => ({ ok: true as const, value: {} }),
      post: async (op: OpName, body: MutationBody) => {
        log.push({ op, body });
        return result;
      },
    };
  }

  test('retweet sends CreateRetweet with { tweet_id, dark_request: false }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.retweet('12345');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('CreateRetweet');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '12345', dark_request: false });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('unretweet sends DeleteRetweet with { source_tweet_id, dark_request: false } (NOT tweet_id)', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.unretweet('99988877');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('DeleteRetweet');
    // CRITICAL: key is source_tweet_id, NOT tweet_id
    expect(log[0]?.body.variables).toEqual({ source_tweet_id: '99988877', dark_request: false });
    expect((log[0]?.body.variables as Record<string, unknown>).tweet_id).toBeUndefined();
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('deleteTweet sends DeleteTweet with { tweet_id, dark_request: false }', async () => {
    const log: Array<{ op: string; body: MutationBody }> = [];
    const client = writeClient({ ok: true, value: { data: {} } }, log);
    const engine = createEngine({ cookies, client, sleep: async () => {} });

    await engine.deleteTweet('55544433');

    expect(log).toHaveLength(1);
    expect(log[0]?.op).toBe('DeleteTweet');
    expect(log[0]?.body.variables).toEqual({ tweet_id: '55544433', dark_request: false });
    expect(log[0]?.body.features).toBeUndefined();
  });

  test('retweet throws ALREADY_DONE when already retweeted (code 327)', async () => {
    const client = writeClient(
      {
        ok: true,
        value: { errors: [{ code: 327, message: 'You have already retweeted this Tweet.' }] },
      },
      [],
    );
    const engine = createEngine({ cookies, client, sleep: async () => {} });
    await expect(engine.retweet('1')).rejects.toMatchObject({ code: 'ALREADY_DONE' });
  });
});

// ── engine.follow / unfollow ─────────────────────────────────────────────────

describe('engine.follow / unfollow', () => {
  /** A fake that serves a UserByScreenName lookup returning a specific userId,
   * and records friendshipAction calls via a fake fetchImpl. */
  function followFakes(userId: string, handle: string) {
    const friendshipCalls: Array<{ url: string; body: string }> = [];
    const client = fakeClientByOp({
      UserByScreenName: { _start: userByScreenNameResponse(userId, handle) },
    });
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      friendshipCalls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ id_str: userId }), { status: 200 });
    }) as typeof fetch;
    return { client, fakeFetch, friendshipCalls };
  }

  test('follow resolves handle to userId via getUser and calls friendshipAction create', async () => {
    const { client, fakeFetch, friendshipCalls } = followFakes('44196397', 'jack');
    const engine = createEngine({
      cookies,
      client,
      fetchImpl: fakeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    await engine.follow('jack');

    expect(friendshipCalls).toHaveLength(1);
    expect(friendshipCalls[0]?.url).toBe('https://x.com/i/api/1.1/friendships/create.json');
    expect(friendshipCalls[0]?.body).toContain('user_id=44196397');
  });

  test('unfollow resolves handle to userId via getUser and calls friendshipAction destroy', async () => {
    const { client, fakeFetch, friendshipCalls } = followFakes('44196397', 'jack');
    const engine = createEngine({
      cookies,
      client,
      fetchImpl: fakeFetch,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });

    await engine.unfollow('jack');

    expect(friendshipCalls).toHaveLength(1);
    expect(friendshipCalls[0]?.url).toBe('https://x.com/i/api/1.1/friendships/destroy.json');
    expect(friendshipCalls[0]?.body).toContain('user_id=44196397');
  });

  test('follow throws NOT_FOUND when handle does not exist', async () => {
    const client = fakeClientByOp({
      UserByScreenName: {
        _start: { data: { user: { result: { __typename: 'UserUnavailable' } } } },
      },
    });
    const engine = createEngine({
      cookies,
      client,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });
    await expect(engine.follow('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('unfollow throws NOT_FOUND when handle does not exist', async () => {
    const client = fakeClientByOp({
      UserByScreenName: {
        _start: { data: { user: { result: { __typename: 'UserUnavailable' } } } },
      },
    });
    const engine = createEngine({
      cookies,
      client,
      transaction: async () => 'fake-txid',
      sleep: async () => {},
    });
    await expect(engine.unfollow('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
