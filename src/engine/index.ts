import { readFileSync } from 'node:fs';
import { toArchiveTweet } from '../archive.ts';
// The Engine — the only network-facing surface. Wires the transaction-id
// generator + auth headers + op config + request driver + parser into the
// high-level research operations the commands consume. Network lives here so
// command logic stays pure and testable. See docs/ENGINE-RESEARCH.md.
import type {
  ArchiveTweet,
  Article,
  BookmarkFolder,
  Community,
  MediaItem,
  SearchResult,
  SelfThreadResult,
  ThreadResult,
  Trend,
  Tweet,
  TweetPage,
  UserPage,
  UserProfile,
} from '../types.ts';
import { type Cookies, buildHeaders } from './auth.ts';
import { type ClientResult, type TransactionProvider, createClient } from './client.ts';
import { getCookies } from './cookies.ts';
import {
  type BuiltRequest,
  type MutationBody,
  type OpName,
  type SearchProduct,
  bookmarkFolderTimelineRequest,
  bookmarkFoldersRequest,
  bookmarksRequest,
  communityRequest,
  communityTweetsRequest,
  homeTimelineRequest,
  likesRequest,
  listRequest,
  mutationBody,
  searchRequest,
  tweetDetailRequest,
  tweetResultRequest,
  userByScreenNameRequest,
  userListRequest,
  userMediaRequest,
  userTweetsRequest,
} from './ops.ts';
import {
  extractTweetMedia,
  parseArticle,
  parseBookmarkFolders,
  parseCommunity,
  parseUserTimeline,
} from './parse-extra.ts';
import {
  extractSelfThread,
  findDict,
  parseSelfThreadPage,
  parseThread,
  parseTimeline,
  parseUserResult,
  placeholderRoot,
} from './parse.ts';
import {
  type SessionSpec,
  assignProxies,
  makeFetch,
  parseAccounts,
  parseProxyList,
} from './pool.ts';
import { ClientTransaction, handleXMigration } from './xctid/index.ts';

const DEFAULT_LIMIT = 40;
/** Settle delay applied after every mutation (write), mirroring twitter-cli's
 * post-write pause — keeps a burst of writes under X's per-action rate limits.
 * Injectable via deps.sleep so tests run instantly. */
const WRITE_DELAY_MS = 500;
/** `archive --full` pacing: base + jitter (ms) between pages — a single-account
 * rate-limit guard for long (~125-page) sweeps (ARCHIVE-PLAN §9.5#7). */
const ARCHIVE_PAGE_DELAY_MIN_MS = 400;
const ARCHIVE_PAGE_DELAY_JITTER_MS = 400;
/** Stop paginating after this many consecutive pages with no fresh tweets. */
const EMPTY_PAGE_TOLERANCE = 3;

/** A failure surfaced from the network/transport layer. Commands map it to an envelope. */
export class EngineError extends Error {
  readonly code: string;
  readonly status?: number;
  /** For RATE_LIMITED: ms the caller should wait before retrying (from x-rate-limit-reset). */
  readonly retryAfterMs?: number;
  constructor(code: string, message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** The transport surface the engine needs — satisfied by createClient, fakeable in tests. */
export interface EngineClient {
  get(op: OpName, request: BuiltRequest): Promise<ClientResult>;
  /**
   * POST a GraphQL mutation. Optional so read-only fakes (which only implement
   * get) stay valid; the engine's mutate() throws a clear error if a lane's
   * client lacks post.
   */
  post?(op: OpName, body: MutationBody): Promise<ClientResult>;
}

export interface SearchOpts {
  product?: SearchProduct;
  limit?: number;
}

/** Options for the generic write primitive `mutate`. */
export interface MutateOpts {
  /** Attach the FEATURES blob to the POST body (CreateTweet and friends need it). */
  withFeatures?: boolean;
}

/** A v1.1 friendships write: `create` = follow, `destroy` = unfollow. */
export type FriendshipKind = 'create' | 'destroy';

export interface UserTweetsOpts {
  replies?: boolean;
  limit?: number;
  /** Stop paginating once a tweet with id <= this is seen (incremental sync watermark). */
  stopAtId?: string;
}

export interface PageOpts {
  limit?: number;
  /** Stop paginating once a tweet with id <= this is seen (incremental sync watermark). */
  stopAtId?: string;
}

export interface ThreadOpts {
  /** Max replies to collect across all pages (default: DEFAULT_LIMIT). */
  limit?: number;
}

export interface SelfThreadOpts {
  /** Max TweetDetail pages to read (the first + ShowMore continuations). Default 5. */
  maxPages?: number;
}

const SELF_THREAD_MAX_PAGES = 5;

/** Shared options for any rich-archive timeline sweep (bookmarks/user/list/search/likes/feed). */
export interface ArchiveOpts {
  /** Maximum number of tweets to collect (default: DEFAULT_LIMIT). */
  limit?: number;
  /**
   * Set of already-archived tweet ids. When provided and `full` is not set,
   * pagination stops after `tolerance` consecutive known ids (membership stop).
   */
  knownIds?: Set<string>;
  /**
   * When true, ignore `knownIds` and page through up to `limit` tweets
   * (full rebuild / repair run).
   */
  full?: boolean;
}

export interface ArchiveBookmarksOpts extends ArchiveOpts {}

/** Snowflake ids are time-ordered; compare as BigInt, falling back to string length/compare. */
function idLte(a: string, b: string): boolean {
  try {
    return BigInt(a) <= BigInt(b);
  } catch {
    return a.length === b.length ? a <= b : a.length < b.length;
  }
}

/** X mutation error codes that mean "this action was already performed" (idempotent no-op):
 * 139 already-favorited, 327 already-retweeted, 405 already-bookmarked. */
const ALREADY_DONE_CODES = new Set([139, 327, 405]);

/** The first GraphQL error in a mutation response body, if the body carries an errors[]. */
function firstWriteError(body: unknown): { code?: number; message?: string } | null {
  if (body === null || typeof body !== 'object') return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const first = errors[0];
  if (first === null || typeof first !== 'object') return { message: String(first) };
  const code = (first as { code?: unknown }).code;
  const message = (first as { message?: unknown }).message;
  const out: { code?: number; message?: string } = {};
  if (typeof code === 'number') out.code = code;
  if (typeof message === 'string') out.message = message;
  return out;
}

/**
 * Map a mutation response body's in-band GraphQL error to an EngineError, or null
 * if the body is clean. X returns 200 with an `errors[]` for "already favorited /
 * retweeted" duplicates — those become ALREADY_DONE; anything else WRITE_FAILED.
 */
function writeErrorFor(op: OpName, body: unknown): EngineError | null {
  const err = firstWriteError(body);
  if (err === null) return null;
  const message = err.message ?? `write ${op} failed`;
  const dup =
    (err.code !== undefined && ALREADY_DONE_CODES.has(err.code)) ||
    /already/i.test(err.message ?? '');
  return new EngineError(dup ? 'ALREADY_DONE' : 'WRITE_FAILED', message);
}

export interface Engine {
  search(query: string, opts?: SearchOpts): Promise<SearchResult>;
  user(handle: string): Promise<UserProfile | null>;
  userTweets(handle: string, opts?: UserTweetsOpts): Promise<TweetPage>;
  userMedia(handle: string, opts?: PageOpts): Promise<TweetPage>;
  bookmarks(opts?: PageOpts): Promise<TweetPage>;
  /**
   * A tweet plus its reply conversation, following the cursor across pages until
   * `limit` replies (default DEFAULT_LIMIT) or the conversation is exhausted.
   * The result reports `returnedCount` / `claimedCount` / `truncated`, and carries a
   * `warning` when the root claims replies but none came back — so a partial fetch
   * can never read as "this tweet has no replies".
   */
  thread(id: string, opts?: ThreadOpts): Promise<ThreadResult>;
  /**
   * A post plus the author's own continuation — their reply chain under it, in order,
   * rich (media/articles/quotes), without anyone else's replies. One TweetDetail call
   * for most posts; a long thread X cuts with ShowMore costs one more per cut.
   */
  selfThread(id: string, opts?: SelfThreadOpts): Promise<SelfThreadResult>;
  list(listId: string, opts?: PageOpts): Promise<TweetPage>;
  followers(handle: string, opts?: PageOpts): Promise<UserPage>;
  following(handle: string, opts?: PageOpts): Promise<UserPage>;
  retweeters(tweetId: string, opts?: PageOpts): Promise<UserPage>;
  likers(tweetId: string, opts?: PageOpts): Promise<UserPage>;
  quoters(tweetId: string, opts?: SearchOpts): Promise<SearchResult>;
  trends(opts?: { woeid?: number; limit?: number }): Promise<Trend[]>;
  article(tweetId: string): Promise<Article | null>;
  media(tweetId: string): Promise<MediaItem[]>;
  community(communityId: string, opts?: PageOpts): Promise<TweetPage>;
  communityInfo(communityId: string): Promise<Community | null>;
  /**
   * Fetch bookmarks at full fidelity and return them as ArchiveTweet[].
   * Default (incremental): stops after `tolerance` consecutive known ids when `knownIds` is provided.
   * With `full: true`: ignores `knownIds` and pages up to `limit`.
   */
  archiveBookmarks(opts?: ArchiveBookmarksOpts): Promise<ArchiveTweet[]>;
  /**
   * Fetch a user's timeline at full fidelity and return them as ArchiveTweet[].
   * Resolves the user via getUser(handle) — throws NOT_FOUND if the handle doesn't exist.
   * With `replies: true` uses the UserTweetsAndReplies op.
   * Default (incremental): stops after `tolerance` consecutive known ids when `knownIds` is provided.
   * With `full: true`: ignores `knownIds` and pages up to `limit`.
   */
  archiveUserPosts(
    handle: string,
    opts?: ArchiveOpts & { replies?: boolean },
  ): Promise<ArchiveTweet[]>;
  /**
   * Fetch the authenticated user's own posts at full fidelity as ArchiveTweet[].
   * Resolves self handle via me() — throws INVALID_INPUT if null.
   * Delegates to archiveUserPosts internally.
   */
  archiveMyPosts(opts?: ArchiveOpts & { replies?: boolean }): Promise<ArchiveTweet[]>;
  /**
   * Fetch search results at full fidelity and return them as ArchiveTweet[].
   * Accepts an optional `product` (default: 'Top') to control result ranking.
   *
   * NOTE: Search results are NOT id-monotonic — X reorders them run-to-run.
   * Membership-stop is therefore unreliable for search and is intentionally
   * disabled: `knownIds` is always ignored and the full page-to-limit sweep
   * is performed regardless. Pass `limit` to cap how many tweets are collected.
   */
  archiveSearch(
    query: string,
    opts?: ArchiveOpts & { product?: SearchProduct },
  ): Promise<ArchiveTweet[]>;
  /**
   * Fetch a Twitter List timeline at full fidelity and return them as ArchiveTweet[].
   * List timelines ARE id-ordered (newest-first), so the normal incremental
   * membership-stop applies: provide `knownIds` for incremental runs, or pass
   * `full: true` to page through everything up to `limit`.
   */
  archiveList(listId: string, opts?: ArchiveOpts): Promise<ArchiveTweet[]>;
  /**
   * Fetch a user's liked tweets (slim research view) and return a TweetPage.
   * Resolves userId via getUser(handle) — throws NOT_FOUND if the handle doesn't exist.
   *
   * NOTE: X only exposes the AUTHENTICATED user's own likes since June 2024.
   * Requesting another user's likes will likely return an empty or error response.
   */
  likes(handle: string, opts?: PageOpts): Promise<TweetPage>;
  /**
   * Fetch a user's liked tweets at full fidelity and return them as ArchiveTweet[].
   * Resolves userId via getUser(handle) — throws NOT_FOUND if the handle doesn't exist.
   * Likes ARE id-ordered enough for incremental: supports knownIds / full like bookmarks.
   * When handle is omitted, defaults to the authenticated user via me().
   *
   * NOTE: X only exposes the AUTHENTICATED user's own likes since June 2024.
   * Requesting another user's likes will likely return an empty or error response.
   */
  archiveLikes(handle: string, opts?: ArchiveOpts): Promise<ArchiveTweet[]>;
  /**
   * Fetch the authenticated user's home timeline (slim research view) as a TweetPage.
   * With `following: true` uses HomeLatestTimeline (chronological); otherwise HomeTimeline (algorithmic).
   * No getUser lookup needed — the feed is always for the authenticated session.
   */
  feed(opts?: { following?: boolean; limit?: number }): Promise<TweetPage>;
  /**
   * Fetch the authenticated user's home timeline at full fidelity as ArchiveTweet[].
   * With `following: true` uses HomeLatestTimeline (chronological); otherwise HomeTimeline (algorithmic).
   *
   * NOTE: The home feed reorders and injects promoted content run-to-run and is NOT
   * reliably id-incremental (like search). Membership-stop is therefore unreliable —
   * `knownIds` is always ignored and a full page-to-limit sweep is performed. Pass
   * `limit` to cap how many tweets are collected.
   */
  archiveFeed(opts?: ArchiveOpts & { following?: boolean }): Promise<ArchiveTweet[]>;
  /**
   * List the authenticated user's bookmark folders.
   * Paginates BookmarkFoldersSlice (max 10 pages, same as twitter-cli).
   */
  bookmarkFolders(): Promise<BookmarkFolder[]>;
  /**
   * Fetch the tweets in a bookmark folder (slim research view) as a TweetPage.
   * Paginates BookmarkFolderTimeline up to opts.limit tweets.
   */
  folderTimeline(folderId: string, opts?: PageOpts): Promise<TweetPage>;
  /**
   * Fetch tweets in a bookmark folder at full fidelity as ArchiveTweet[].
   * Folder timelines are bookmark-ordered (like the main bookmarks list), so the
   * default incremental membership-stop applies — same as archiveBookmarks.
   */
  archiveBookmarkFolder(folderId: string, opts?: ArchiveOpts): Promise<ArchiveTweet[]>;
  /** The authenticated user's own @handle (from the session), or null. Memoized. */
  me(): Promise<string | null>;
  /**
   * The authenticated user's full profile (handle + all UserProfile fields).
   * Returns null if me() returns null (not logged in) or the profile lookup fails.
   */
  whoami(): Promise<UserProfile | null>;
  /**
   * Generic GraphQL write primitive (plumbing for the T8–T10 write commands —
   * post / like / retweet / bookmark / delete). POSTs the mutation via
   * client.post (which carries the x-csrf-token from the ct0 cookie), applies the
   * injectable write-delay, and returns the parsed response `data`.
   *
   * Throws EngineError on transport failure (codes mirror the read path:
   * AUTH_FAILED, RATE_LIMITED, FEATURE_DRIFT, …). A 200 response whose body
   * carries an "already performed" / duplicate error (e.g. already-favorited,
   * already-retweeted) is mapped to code `ALREADY_DONE`; other in-body GraphQL
   * errors are mapped to `WRITE_FAILED`.
   *
   * @param op          The write op (CreateTweet, FavoriteTweet, …).
   * @param variables   The mutation variables.
   * @param opts        `withFeatures: true` to attach the FEATURES blob.
   */
  mutate(op: OpName, variables: Record<string, unknown>, opts?: MutateOpts): Promise<unknown>;
  /**
   * Like a tweet (FavoriteTweet mutation).
   * Reversible — no confirmation required.
   * Throws ALREADY_DONE (via mutate) when the tweet is already liked.
   *
   * @param tweetId  The snowflake id of the tweet to like.
   */
  like(tweetId: string): Promise<void>;
  /**
   * Unlike a tweet (UnfavoriteTweet mutation).
   * Reversible — no confirmation required.
   * Throws ALREADY_DONE (via mutate) when the tweet is not currently liked.
   *
   * @param tweetId  The snowflake id of the tweet to unlike.
   */
  unlike(tweetId: string): Promise<void>;
  /**
   * Bookmark a tweet (CreateBookmark mutation).
   * Reversible — no confirmation required.
   * Throws ALREADY_DONE (via mutate) when the tweet is already bookmarked.
   *
   * @param tweetId  The snowflake id of the tweet to bookmark.
   */
  bookmark(tweetId: string): Promise<void>;
  /**
   * Remove a bookmark (DeleteBookmark mutation).
   * Reversible — no confirmation required.
   * Throws ALREADY_DONE (via mutate) when the tweet is not currently bookmarked.
   *
   * @param tweetId  The snowflake id of the tweet to unbookmark.
   */
  unbookmark(tweetId: string): Promise<void>;
  /**
   * Retweet a tweet (CreateRetweet mutation).
   * Reversible — no confirmation required.
   * Throws ALREADY_DONE (via mutate) when the tweet is already retweeted.
   *
   * @param tweetId  The snowflake id of the tweet to retweet.
   */
  retweet(tweetId: string): Promise<void>;
  /**
   * Undo a retweet (DeleteRetweet mutation).
   * Reversible — no confirmation required.
   * Note: uses `source_tweet_id` (not `tweet_id`) as the mutation variable key.
   *
   * @param tweetId  The snowflake id of the original tweet to un-retweet.
   */
  unretweet(tweetId: string): Promise<void>;
  /**
   * Permanently delete a tweet (DeleteTweet mutation).
   * DESTRUCTIVE — requires explicit confirmation via the `requireConfirmation` guard
   * in the runner before this engine method is called.
   *
   * @param tweetId  The snowflake id of the tweet to delete.
   */
  deleteTweet(tweetId: string): Promise<void>;
  /**
   * Follow a user account.
   * Resolves the user id via getUser(handle) — throws NOT_FOUND if the handle
   * does not exist. Then calls friendshipAction('create', userId).
   * Reversible — no confirmation required.
   *
   * @param handle  The @handle (without @) of the user to follow.
   */
  follow(handle: string): Promise<void>;
  /**
   * Unfollow a user account.
   * Resolves the user id via getUser(handle) — throws NOT_FOUND if the handle
   * does not exist. Then calls friendshipAction('destroy', userId).
   * Reversible — no confirmation required.
   *
   * @param handle  The @handle (without @) of the user to unfollow.
   */
  unfollow(handle: string): Promise<void>;
  /**
   * Upload a local image file via the chunked media upload API and return its
   * `media_id_string`. Supports JPEG, PNG, GIF, and WebP. Throws EngineError
   * INVALID_INPUT for unsupported extensions and MEDIA_UPLOAD_FAILED on any
   * network/API error during the INIT→APPEND→FINALIZE sequence.
   *
   * @param filePath  Absolute or relative path to the image file.
   */
  uploadMedia(filePath: string): Promise<string>;
  /**
   * Create a tweet (post, reply, or quote).
   *
   * - Plain post: `engine.post('Hello world!')`
   * - Reply: `engine.post('Nice thread!', { replyToId: '123456' })`
   * - Quote: `engine.post('Interesting take', { quoteTweetId: '789012' })`
   *
   * Quote and reply are mutually exclusive in practice; when both are supplied,
   * reply takes precedence (the `reply` variable is added and `attachment_url` is
   * not set).
   *
   * @param mediaIds  Up to 4 media_id_string values from uploadMedia() to attach.
   * @returns `{ id, url }` where `id` is the newly-created tweet's snowflake id
   *   and `url` is its canonical `https://x.com/i/status/<id>` permalink.
   */
  post(
    text: string,
    opts?: { replyToId?: string; quoteTweetId?: string; mediaIds?: string[] },
  ): Promise<{ id: string; url: string }>;
  /**
   * v1.1 REST follow/unfollow primitive (plumbing for the T9/T10 follow commands).
   * POSTs the form-encoded friendships endpoint (`create` = follow, `destroy` =
   * unfollow) with the x-csrf-token header, applies the write-delay, and returns
   * the parsed JSON. Throws EngineError on a non-ok response.
   *
   * @param kind    'create' to follow, 'destroy' to unfollow.
   * @param userId  The target user's numeric id.
   */
  friendshipAction(kind: FriendshipKind, userId: string): Promise<unknown>;
}

export interface EngineDeps {
  /** Cookies for auth. Omit to auto-extract from the local browser (getCookies). */
  cookies?: Cookies;
  fetchImpl?: typeof fetch;
  /** Backoff between cold-start retries. Injectable (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable transport (tests). Defaults to a real client over the X API. */
  client?: EngineClient;
  /** Injectable transport lanes (tests) — drives account-pool rotation. Overrides `client`. */
  clients?: EngineClient[];
  /** Injectable transaction provider (tests). Defaults to the xctid generator. */
  transaction?: TransactionProvider;
}

/** One rotation lane: a transport plus the cookies/fetch the direct-REST helpers reuse. */
interface Lane {
  client: EngineClient;
  cookies: Cookies;
  fetchImpl: typeof fetch;
}

/** Error codes that mean "this account/IP is exhausted" — worth failing over to the next lane. */
const ROTATE_CODES = new Set(['RATE_LIMITED', 'AUTH_FAILED']);

/** A fresh transaction-id + the homepage bundle can transiently 404; retry this many times. */
const MAX_NOTFOUND_RETRIES = 2;
const RETRY_BACKOFF_MS = 400;

/** A lazy x-client-transaction-id provider that (re)initializes from the X homepage. */
function createTransactionProvider(
  fetchImpl?: typeof fetch,
  sleep?: (ms: number) => Promise<void>,
): {
  provider: TransactionProvider;
  refresh: () => Promise<void>;
} {
  let ctPromise: Promise<ClientTransaction> | undefined;
  const init = async (): Promise<ClientTransaction> =>
    ClientTransaction.create(await handleXMigration(fetchImpl, { sleep }));
  // A failed init is dropped, not cached: the next request re-bootstraps instead
  // of replaying the same rejection for the life of the process (MCP is long-lived).
  const start = (): Promise<ClientTransaction> => {
    const attempt = init();
    ctPromise = attempt;
    attempt.catch(() => {
      if (ctPromise === attempt) ctPromise = undefined;
    });
    return attempt;
  };
  const get = (): Promise<ClientTransaction> => ctPromise ?? start();
  return {
    provider: async (method, path) => (await get()).generateTransactionId(method, path),
    refresh: async () => {
      await start();
    },
  };
}

/**
 * Optional membership-stop configuration for `paginate`.
 * When provided, paginate counts CONSECUTIVE already-known ids; once the count
 * reaches `tolerance` (default 3) it stops. Only tweets whose id is NOT known
 * are collected.
 */
export interface MembershipStop {
  isKnown: (id: string) => boolean;
  tolerance?: number;
}

/** State threaded through `collectPageTweets` for the membership-stop bookkeeping. */
interface CollectState {
  consecutiveKnown: number;
}

/**
 * Drain one page's tweets into `out`, updating `seen` and `state` in-place.
 * Returns `{ fresh, reachedWatermark, reachedMembershipStop }`.
 */
function collectPageTweets(
  pageTweets: Tweet[],
  out: Tweet[],
  seen: Set<string>,
  state: CollectState,
  stopAtId: string | undefined,
  stop: MembershipStop | undefined,
  membershipTolerance: number,
): { fresh: number; reachedWatermark: boolean; reachedMembershipStop: boolean } {
  let fresh = 0;
  for (const t of pageTweets) {
    if (stopAtId !== undefined && idLte(t.id, stopAtId)) {
      return { fresh, reachedWatermark: true, reachedMembershipStop: false };
    }
    if (seen.has(t.id)) continue;
    seen.add(t.id);

    if (stop?.isKnown(t.id)) {
      // Known tweet — count toward consecutive streak but don't collect.
      state.consecutiveKnown += 1;
      if (state.consecutiveKnown >= membershipTolerance) {
        return { fresh, reachedWatermark: false, reachedMembershipStop: true };
      }
    } else {
      // Fresh (unknown) tweet — reset streak and collect.
      state.consecutiveKnown = 0;
      out.push(t);
      fresh += 1;
    }
  }
  return { fresh, reachedWatermark: false, reachedMembershipStop: false };
}

/** Follows bottom cursors, de-duping by id, until `limit`, `stopAtId`, `stop`, or exhaustion. */
async function paginate(
  fetchPage: (cursor?: string) => Promise<TweetPage>,
  limit: number,
  stopAtId?: string,
  stop?: MembershipStop,
): Promise<TweetPage> {
  const tweets: Tweet[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let emptyStreak = 0;
  const membershipTolerance = stop?.tolerance ?? 3;
  const state: CollectState = { consecutiveKnown: 0 };
  let reachedWatermark = false;
  let reachedMembershipStop = false;

  while (tweets.length < limit && !reachedWatermark && !reachedMembershipStop) {
    const page = await fetchPage(cursor);
    let fresh: number;
    ({ fresh, reachedWatermark, reachedMembershipStop } = collectPageTweets(
      page.tweets,
      tweets,
      seen,
      state,
      stopAtId,
      stop,
      membershipTolerance,
    ));

    if (reachedWatermark || reachedMembershipStop) break;
    if (stop === undefined) {
      emptyStreak = fresh === 0 ? emptyStreak + 1 : 0;
      if (emptyStreak >= EMPTY_PAGE_TOLERANCE) break;
    }

    if (page.nextCursor === undefined || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }

  const out: TweetPage = { tweets: tweets.slice(0, limit) };
  // When we stopped at the watermark or membership stop the timeline isn't exhausted,
  // but there's nothing newer to fetch, so we intentionally omit nextCursor.
  if (cursor !== undefined && !reachedWatermark && !reachedMembershipStop) out.nextCursor = cursor;
  return out;
}

/**
 * Follows a conversation's cursor, merging pages into one ThreadResult: the root
 * comes from page 1, replies accumulate (de-duped by id, focal tweet excluded by
 * parseThread), and the sweep stops at `limit`, exhaustion, a repeated cursor, or
 * EMPTY_PAGE_TOLERANCE pages with nothing fresh.
 *
 * Unlike `paginate`, this never over-collects and then slices. When the limit lands
 * mid-page it returns the cursor that produced THAT page, so resuming re-reads a few
 * already-seen replies instead of silently skipping the unread remainder — the whole
 * point of a command whose failure mode was losing replies without saying so.
 */
async function paginateThread(
  fetchPage: (cursor?: string) => Promise<ThreadResult>,
  focalTweetId: string,
  limit: number,
): Promise<ThreadResult> {
  const replies: Tweet[] = [];
  const seen = new Set<string>([focalTweetId]);
  let root: Tweet | undefined;
  /** The cursor that produced the page being read (undefined on page 1). */
  let pageCursor: string | undefined;
  let nextCursor: string | undefined;
  let emptyStreak = 0;
  let truncated = false;

  for (;;) {
    const page = await fetchPage(pageCursor);
    if (root === undefined) root = page.root;

    let fresh = 0;
    for (const reply of page.replies) {
      if (seen.has(reply.id)) continue;
      if (replies.length >= limit) {
        truncated = true;
        nextCursor = pageCursor;
        break;
      }
      seen.add(reply.id);
      replies.push(reply);
      fresh += 1;
    }
    if (truncated) break;

    if (page.nextCursor === undefined || page.nextCursor === pageCursor) break;

    if (fresh === 0) {
      emptyStreak += 1;
      if (emptyStreak >= EMPTY_PAGE_TOLERANCE) break;
    } else {
      emptyStreak = 0;
    }

    if (replies.length >= limit) {
      // Filled the limit exactly on a page boundary — more sits behind the next cursor.
      truncated = true;
      nextCursor = page.nextCursor;
      break;
    }
    pageCursor = page.nextCursor;
  }

  return buildThreadResult(root ?? placeholderRoot(focalTweetId), replies, nextCursor, truncated);
}

/** Assemble the merged thread plus its claimed-vs-returned reporting. */
function buildThreadResult(
  root: Tweet,
  replies: Tweet[],
  nextCursor: string | undefined,
  truncated: boolean,
): ThreadResult {
  const claimedCount = root.metrics.replies;
  const result: ThreadResult = {
    root,
    replies,
    returnedCount: replies.length,
    truncated,
  };
  if (claimedCount !== undefined) result.claimedCount = claimedCount;
  if (nextCursor !== undefined) result.nextCursor = nextCursor;
  // The issue-#4 state: X reports replies but hands back none. Say so loudly rather
  // than let a partial fetch read as "this tweet has no replies".
  if (claimedCount !== undefined && claimedCount > 0 && replies.length === 0) {
    result.warning = `X returned no replies although the root reports ${claimedCount} — the conversation is gated or the fetch came back empty. Retry, or use \`quoters\` to find responses.`;
  }
  return result;
}

/** Follows bottom cursors for a user-list timeline, de-duping by id, up to `limit`. */
async function paginateUsers(
  fetchPage: (cursor?: string) => Promise<UserPage>,
  limit: number,
): Promise<UserPage> {
  const users: UserProfile[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let emptyStreak = 0;

  while (users.length < limit) {
    const page = await fetchPage(cursor);
    let fresh = 0;
    for (const u of page.users) {
      if (seen.has(u.id)) continue;
      seen.add(u.id);
      users.push(u);
      fresh += 1;
    }
    if (fresh === 0) {
      emptyStreak += 1;
      if (emptyStreak >= EMPTY_PAGE_TOLERANCE) break;
    } else {
      emptyStreak = 0;
    }
    if (page.nextCursor === undefined || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }

  const out: UserPage = { users: users.slice(0, limit) };
  if (cursor !== undefined) out.nextCursor = cursor;
  return out;
}

/**
 * Core pagination loop for rich-fidelity archive collection.
 * Shared by all archive targets (bookmarks, user, list, search, likes, feed).
 *
 * @param fetchPage  - Function that fetches one page given an optional cursor.
 * @param opts       - Limit, knownIds (for membership-stop), and full-mode flag.
 * @param sleep      - Injectable sleep (for jittered inter-page pacing on full runs).
 * @returns          - Collected ArchiveTweet[] (up to limit, de-duped, in source order).
 */
async function archiveTimeline(
  fetchPage: (cursor?: string) => Promise<TweetPage>,
  opts: ArchiveOpts,
  sleep: (ms: number) => Promise<void>,
): Promise<ArchiveTweet[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const full = opts.full === true;
  const knownIds = opts.knownIds;

  // Build membership stop only for incremental (non-full) runs when knownIds is given.
  const membershipStop: MembershipStop | undefined =
    !full && knownIds !== undefined && knownIds.size > 0
      ? { isKnown: (id) => knownIds.has(id) }
      : undefined;

  let pageCount = 0;
  const page = await paginate(
    async (cursor) => {
      // Polite pacing for full runs: a jittered delay between pages keeps a
      // single-account, ~125-page sweep under X's rate limits (skip first page).
      if (full && pageCount > 0) {
        await sleep(
          ARCHIVE_PAGE_DELAY_MIN_MS + Math.floor(Math.random() * ARCHIVE_PAGE_DELAY_JITTER_MS),
        );
      }
      pageCount += 1;
      return fetchPage(cursor);
    },
    limit,
    undefined,
    membershipStop,
  );

  return page.tweets.map(toArchiveTweet);
}

export function createEngine(deps: EngineDeps): Engine {
  const baseFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const txn = deps.transaction
    ? { provider: deps.transaction, refresh: async () => {} }
    : createTransactionProvider(deps.fetchImpl, sleep);

  // Resolve the session pool: XRELAY_ACCOUNTS (multi-account) or a single
  // session from deps.cookies / the browser, each optionally behind a proxy.
  // Cookies auto-extract from the browser only when no explicit ones are given.
  function resolveSpecs(): SessionSpec[] {
    const accountsRaw = (process.env.XRELAY_ACCOUNTS ?? '').trim();
    const proxies = parseProxyList(process.env.XRELAY_PROXIES ?? '');
    let specs = accountsRaw.length > 0 ? parseAccounts(accountsRaw) : [];
    if (specs.length === 0) {
      const spec: SessionSpec = { cookies: deps.cookies ?? getCookies(), label: 'default' };
      const singleProxy = (process.env.XRELAY_PROXY ?? '').trim();
      if (singleProxy.length > 0) spec.proxy = singleProxy;
      specs = [spec];
    }
    return assignProxies(specs, proxies);
  }

  // Build the rotation lanes. Injected clients (tests) become lanes verbatim;
  // otherwise one createClient per session spec, each bound to its proxy fetch.
  function buildLanes(): Lane[] {
    const injected = deps.clients ?? (deps.client ? [deps.client] : undefined);
    const fallbackCookies: Cookies = deps.cookies ?? { authToken: '', ct0: '' };
    if (injected !== undefined) {
      return injected.map((client) => ({ client, cookies: fallbackCookies, fetchImpl: baseFetch }));
    }
    return resolveSpecs().map((spec) => {
      const fetchImpl = makeFetch(spec.proxy, baseFetch);
      return {
        client: createClient({ cookies: spec.cookies, transaction: txn.provider, fetchImpl }),
        cookies: spec.cookies,
        fetchImpl,
      };
    });
  }

  const lanes = buildLanes();
  let current = 0;
  const activeLane = (): Lane => lanes[current] ?? lanes[0] ?? ({} as Lane);

  // One lane's attempt at a request; on a stale-transaction-id NOT_FOUND (cold
  // start / rotated bundle), refresh the generator and retry with backoff.
  async function callLane(
    lane: Lane,
    op: OpName,
    request: BuiltRequest,
    attempt = 0,
  ): Promise<ClientResult> {
    const res = await lane.client.get(op, request);
    if (res.ok) return res;
    if (res.error.code === 'NOT_FOUND' && attempt < MAX_NOTFOUND_RETRIES) {
      await txn.refresh();
      await sleep(RETRY_BACKOFF_MS * (attempt + 1));
      return callLane(lane, op, request, attempt + 1);
    }
    return res;
  }

  // Runs a request through the current lane, failing over to the next lane when
  // the account/IP is exhausted (rate-limited or auth-rejected). Other errors
  // fail fast on the current lane.
  async function call(op: OpName, request: BuiltRequest): Promise<unknown> {
    let lastError: { code: string; message: string; status?: number; retryAfterMs?: number } = {
      code: 'FETCH_FAILED',
      message: 'no lanes available',
    };
    for (let laneTry = 0; laneTry < lanes.length; laneTry++) {
      const res = await callLane(activeLane(), op, request);
      if (res.ok) return res.value;
      lastError = res.error;
      if (!ROTATE_CODES.has(res.error.code)) break;
      current = (current + 1) % lanes.length;
    }
    throw new EngineError(
      lastError.code,
      lastError.message,
      lastError.status,
      lastError.retryAfterMs,
    );
  }

  // One lane's POST attempt; same stale-txid NOT_FOUND refresh/retry as callLane.
  async function postLane(
    lane: Lane,
    op: OpName,
    body: MutationBody,
    attempt = 0,
  ): Promise<ClientResult> {
    if (lane.client.post === undefined) {
      return {
        ok: false,
        error: {
          code: 'WRITE_FAILED',
          message: 'client has no post() — writes unsupported on this lane',
        },
      };
    }
    const res = await lane.client.post(op, body);
    if (res.ok) return res;
    if (res.error.code === 'NOT_FOUND' && attempt < MAX_NOTFOUND_RETRIES) {
      await txn.refresh();
      await sleep(RETRY_BACKOFF_MS * (attempt + 1));
      return postLane(lane, op, body, attempt + 1);
    }
    return res;
  }

  // POST a mutation through the current lane, failing over on exhaustion exactly
  // like the read `call`. Returns the raw parsed value (the engine maps it).
  async function callPost(op: OpName, body: MutationBody): Promise<unknown> {
    let lastError: { code: string; message: string; status?: number; retryAfterMs?: number } = {
      code: 'WRITE_FAILED',
      message: 'no lanes available',
    };
    for (let laneTry = 0; laneTry < lanes.length; laneTry++) {
      const res = await postLane(activeLane(), op, body);
      if (res.ok) return res.value;
      lastError = res.error;
      if (!ROTATE_CODES.has(res.error.code)) break;
      current = (current + 1) % lanes.length;
    }
    throw new EngineError(
      lastError.code,
      lastError.message,
      lastError.status,
      lastError.retryAfterMs,
    );
  }

  // The generic write primitive (plumbing for T8–T10). POSTs the mutation, maps
  // in-band "already done"/error bodies, applies the write-delay, returns data.
  async function mutate(
    op: OpName,
    variables: Record<string, unknown>,
    opts?: MutateOpts,
  ): Promise<unknown> {
    const body = mutationBody(op, variables, opts?.withFeatures === true);
    const value = await callPost(op, body);
    const writeErr = writeErrorFor(op, value);
    // Settle delay AFTER the request regardless of outcome, so retries from a
    // caller don't hammer X back-to-back.
    await sleep(WRITE_DELAY_MS);
    if (writeErr !== null) throw writeErr;
    return (value as { data?: unknown })?.data ?? value;
  }

  // v1.1 REST follow/unfollow. Mirrors the trends() direct-REST pattern: build the
  // headers via buildHeaders (which sets x-csrf-token from ct0) + a txid, but POST
  // a form-encoded body with the friendships content-type.
  async function friendshipAction(kind: FriendshipKind, userId: string): Promise<unknown> {
    const path = `/i/api/1.1/friendships/${kind}.json`;
    const lane = activeLane();
    const txid = await txn.provider('POST', path);
    const headers = {
      ...buildHeaders({ cookies: lane.cookies, transactionId: txid }),
      'content-type': 'application/x-www-form-urlencoded',
    };
    const form = new URLSearchParams({
      user_id: userId,
      include_profile_interstitial_type: '1',
    }).toString();
    const res = await lane.fetchImpl(`https://x.com${path}`, {
      method: 'POST',
      headers,
      body: form,
    });
    await sleep(WRITE_DELAY_MS);
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'WRITE_FAILED';
      throw new EngineError(code, `friendships/${kind} failed (${res.status})`, res.status);
    }
    return res.json();
  }

  // The authenticated user's @handle, via the v1.1 settings endpoint. Memoized on
  // success only. null means X answered without a handle (logged out); a failure
  // before X answers (transaction-id bootstrap, network) throws, so callers don't
  // misreport it as "not logged in". X answers a rejected transaction id with a
  // 404 (code 34), so a 404 refreshes the signer and retries like `callLane`, then
  // throws NOT_FOUND rather than reading as logged out.
  let mePromise: Promise<string | null> | undefined;
  async function fetchMe(attempt = 0): Promise<string | null> {
    const path = '/1.1/account/settings.json';
    let res: Response;
    try {
      const lane = activeLane();
      const txid = await txn.provider('GET', path);
      res = await lane.fetchImpl(`https://api.x.com${path}`, {
        headers: buildHeaders({ cookies: lane.cookies, transactionId: txid }),
      });
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      const message = e instanceof Error ? e.message : String(e);
      throw new EngineError(
        'FETCH_FAILED',
        typeof code === 'string' ? `${code}: ${message}` : message,
      );
    }
    if (res.status === 404) {
      if (attempt < MAX_NOTFOUND_RETRIES) {
        await txn.refresh();
        await sleep(RETRY_BACKOFF_MS * (attempt + 1));
        return fetchMe(attempt + 1);
      }
      throw new EngineError(
        'NOT_FOUND',
        'account/settings returned 404: X rejected the transaction id (signer drift?), not the session',
        404,
      );
    }
    if (!res.ok) return null;
    try {
      const data = (await res.json()) as { screen_name?: string };
      return data.screen_name ?? null;
    } catch {
      return null;
    }
  }
  const me = (): Promise<string | null> => {
    if (mePromise === undefined) {
      const attempt = fetchMe();
      mePromise = attempt;
      attempt.catch(() => {
        if (mePromise === attempt) mePromise = undefined;
      });
    }
    return mePromise;
  };

  async function getUser(handle: string): Promise<UserProfile | null> {
    const value = await call('UserByScreenName', userByScreenNameRequest({ screenName: handle }));
    const result = findDict(value, 'result', true)[0];
    return parseUserResult(result);
  }

  async function archiveUserPostsImpl(
    handle: string,
    opts?: ArchiveOpts & { replies?: boolean },
  ): Promise<ArchiveTweet[]> {
    const profile = await getUser(handle);
    if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
    const replies = opts?.replies === true;
    return archiveTimeline(
      async (cursor) => {
        const req = userTweetsRequest({ userId: profile.id, replies, cursor });
        const value = await call(req.op, req);
        return parseTimeline(value, { rich: true });
      },
      opts ?? {},
      sleep,
    );
  }

  async function archiveLikesImpl(handle: string, opts?: ArchiveOpts): Promise<ArchiveTweet[]> {
    const profile = await getUser(handle);
    if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
    return archiveTimeline(
      async (cursor) => {
        const value = await call('Likes', likesRequest({ userId: profile.id, cursor }));
        return parseTimeline(value, { rich: true });
      },
      opts ?? {},
      sleep,
    );
  }

  /** Map of image file extensions to MIME types supported by the upload API. */
  const MIME_MAP: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
  };

  const UPLOAD_URL = 'https://upload.twitter.com/i/media/upload.json';

  /**
   * Upload a local image via the chunked media upload API (INIT→APPEND→FINALIZE).
   * Single-segment upload (one APPEND with segment_index 0) — sufficient for images.
   */
  async function uploadMedia(filePath: string): Promise<string> {
    // Guess MIME from extension.
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    const mimeType = MIME_MAP[ext];
    if (!mimeType) {
      throw new EngineError(
        'INVALID_INPUT',
        `unsupported image extension: .${ext} (supported: jpg, jpeg, png, gif, webp)`,
      );
    }

    const fileBytes = readFileSync(filePath);
    const totalBytes = fileBytes.length;

    const lane = activeLane();
    const txid = await txn.provider('POST', '/i/media/upload.json');
    // Build headers without content-type — we set it per-request below.
    const baseHeaders = buildHeaders({ cookies: lane.cookies, transactionId: txid });
    // Remove content-type so we can set it properly per request.
    const { 'content-type': _ct, ...headersNoContentType } = baseHeaders;

    // INIT — form-urlencoded fields.
    const initForm = new URLSearchParams({
      command: 'INIT',
      total_bytes: String(totalBytes),
      media_type: mimeType,
    });
    const initRes = await lane.fetchImpl(UPLOAD_URL, {
      method: 'POST',
      headers: { ...headersNoContentType, 'content-type': 'application/x-www-form-urlencoded' },
      body: initForm.toString(),
    });
    if (!initRes.ok) {
      await sleep(WRITE_DELAY_MS);
      throw new EngineError(
        'MEDIA_UPLOAD_FAILED',
        `media INIT failed (${initRes.status})`,
        initRes.status,
      );
    }
    const initData = (await initRes.json()) as { media_id_string?: string };
    const mediaId = initData.media_id_string;
    if (!mediaId) {
      await sleep(WRITE_DELAY_MS);
      throw new EngineError('MEDIA_UPLOAD_FAILED', 'media INIT returned no media_id_string');
    }

    // APPEND — multipart/form-data with the binary blob.
    const appendForm = new FormData();
    appendForm.set('command', 'APPEND');
    appendForm.set('media_id', mediaId);
    appendForm.set('segment_index', '0');
    appendForm.set('media', new Blob([fileBytes], { type: mimeType }));
    // Bun's fetch sets the multipart content-type automatically when body is FormData.
    const appendRes = await lane.fetchImpl(UPLOAD_URL, {
      method: 'POST',
      headers: headersNoContentType,
      body: appendForm,
    });
    if (!appendRes.ok) {
      await sleep(WRITE_DELAY_MS);
      throw new EngineError(
        'MEDIA_UPLOAD_FAILED',
        `media APPEND failed (${appendRes.status})`,
        appendRes.status,
      );
    }

    // FINALIZE — form-urlencoded fields.
    const finalizeForm = new URLSearchParams({ command: 'FINALIZE', media_id: mediaId });
    const finalizeRes = await lane.fetchImpl(UPLOAD_URL, {
      method: 'POST',
      headers: { ...headersNoContentType, 'content-type': 'application/x-www-form-urlencoded' },
      body: finalizeForm.toString(),
    });
    await sleep(WRITE_DELAY_MS);
    if (!finalizeRes.ok) {
      throw new EngineError(
        'MEDIA_UPLOAD_FAILED',
        `media FINALIZE failed (${finalizeRes.status})`,
        finalizeRes.status,
      );
    }

    return mediaId;
  }

  // Build a CreateTweet variables object per the twitter-cli spec.
  // CreateTweet requires `withFeatures: true` — always passed by the post() caller.
  async function postTweet(
    text: string,
    opts?: { replyToId?: string; quoteTweetId?: string; mediaIds?: string[] },
  ): Promise<{ id: string; url: string }> {
    const mediaEntities = (opts?.mediaIds ?? []).map((id) => ({
      media_id: id,
      tagged_users: [],
    }));
    const variables: Record<string, unknown> = {
      tweet_text: text,
      media: { media_entities: mediaEntities, possibly_sensitive: false },
      semantic_annotation_ids: [],
      dark_request: false,
    };
    if (opts?.replyToId) {
      variables.reply = {
        in_reply_to_tweet_id: opts.replyToId,
        exclude_reply_user_ids: [],
      };
    } else if (opts?.quoteTweetId) {
      // Match twitter-cli exactly (client.py:696): /i/status/<id>, NOT /i/web/status/<id>.
      variables.attachment_url = `https://x.com/i/status/${opts.quoteTweetId}`;
    }
    const data = await mutate('CreateTweet', variables, { withFeatures: true });
    // X returns { create_tweet: { tweet_results: { result: { rest_id: '<id>' } } } }
    const id: string =
      (
        data as {
          create_tweet?: { tweet_results?: { result?: { rest_id?: string } } };
        }
      )?.create_tweet?.tweet_results?.result?.rest_id ?? '';
    const url = `https://x.com/i/status/${id}`;
    return { id, url };
  }

  return {
    me,
    mutate,
    friendshipAction,
    uploadMedia,
    post: postTweet,

    async like(tweetId) {
      await mutate('FavoriteTweet', { tweet_id: tweetId });
    },

    async unlike(tweetId) {
      await mutate('UnfavoriteTweet', { tweet_id: tweetId, dark_request: false });
    },

    async bookmark(tweetId) {
      await mutate('CreateBookmark', { tweet_id: tweetId });
    },

    async unbookmark(tweetId) {
      await mutate('DeleteBookmark', { tweet_id: tweetId });
    },

    async retweet(tweetId) {
      await mutate('CreateRetweet', { tweet_id: tweetId, dark_request: false });
    },

    async unretweet(tweetId) {
      // NOTE: DeleteRetweet uses `source_tweet_id`, NOT `tweet_id`.
      await mutate('DeleteRetweet', { source_tweet_id: tweetId, dark_request: false });
    },

    async deleteTweet(tweetId) {
      await mutate('DeleteTweet', { tweet_id: tweetId, dark_request: false });
    },

    async follow(handle) {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      await friendshipAction('create', profile.id);
    },

    async unfollow(handle) {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      await friendshipAction('destroy', profile.id);
    },

    async search(query, opts) {
      const product: SearchProduct = opts?.product ?? 'Top';
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      const page = await paginate(async (cursor) => {
        const value = await call('SearchTimeline', searchRequest({ query, product, cursor }));
        return parseTimeline(value);
      }, limit);
      const out: SearchResult = { query, product, tweets: page.tweets };
      if (page.nextCursor !== undefined) out.nextCursor = page.nextCursor;
      return out;
    },

    user: getUser,

    async userTweets(handle, opts) {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const req = userTweetsRequest({ userId: profile.id, replies: opts?.replies, cursor });
          const value = await call(req.op, req);
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    async bookmarks(opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call('Bookmarks', bookmarksRequest({ cursor }));
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    async thread(id, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginateThread(
        async (cursor) => {
          const value = await call(
            'TweetDetail',
            tweetDetailRequest({ focalTweetId: id, ...(cursor !== undefined ? { cursor } : {}) }),
          );
          return parseThread(value, id);
        },
        id,
        limit,
      );
    },

    async selfThread(id, opts) {
      const maxPages = opts?.maxPages ?? SELF_THREAD_MAX_PAGES;
      const tweets: Tweet[] = [];
      const selfIds = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const value = await call(
          'TweetDetail',
          tweetDetailRequest({ focalTweetId: id, ...(cursor !== undefined ? { cursor } : {}) }),
        );
        const page = parseSelfThreadPage(value, { rich: true });
        pages += 1;
        tweets.push(...page.tweets);
        for (const sid of page.selfThreadIds) selfIds.add(sid);
        // Continue only while X cuts the author's own module (ShowMore), never for
        // other people's conversations, and never on a repeated cursor.
        if (page.moreCursor === undefined || page.moreCursor === cursor) {
          cursor = undefined;
          break;
        }
        cursor = page.moreCursor;
        if (pages >= maxPages) break;
      }
      const root = tweets.find((t) => t.id === id) ?? placeholderRoot(id);
      return {
        root,
        thread: extractSelfThread(root, tweets, selfIds),
        pages,
        complete: cursor === undefined,
      };
    },

    async userMedia(handle, opts) {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call('UserMedia', userMediaRequest({ userId: profile.id, cursor }));
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    async list(listId, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call('ListLatestTweetsTimeline', listRequest({ listId, cursor }));
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    followers(handle, opts) {
      return usersByHandle('Followers', handle, opts?.limit ?? DEFAULT_LIMIT);
    },

    following(handle, opts) {
      return usersByHandle('Following', handle, opts?.limit ?? DEFAULT_LIMIT);
    },

    retweeters(tweetId, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginateUsers(async (cursor) => {
        const value = await call('Retweeters', userListRequest('tweet', { id: tweetId, cursor }));
        return parseUserTimeline(value);
      }, limit);
    },

    likers(tweetId, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginateUsers(async (cursor) => {
        const value = await call('Favoriters', userListRequest('tweet', { id: tweetId, cursor }));
        return parseUserTimeline(value);
      }, limit);
    },

    async quoters(tweetId, opts) {
      // No dedicated op — search for tweets quoting this id (recency-windowed).
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      const product: SearchProduct = opts?.product ?? 'Latest';
      const query = `quoted_tweet_id:${tweetId}`;
      const page = await paginate(async (cursor) => {
        const value = await call('SearchTimeline', searchRequest({ query, product, cursor }));
        return parseTimeline(value);
      }, limit);
      const out: SearchResult = { query, product, tweets: page.tweets };
      if (page.nextCursor !== undefined) out.nextCursor = page.nextCursor;
      return out;
    },

    async trends(opts) {
      // The GraphQL trends timeline rotates its opaque token; the v1.1 REST
      // endpoint is stable and woeid-targeted (1 = worldwide).
      const woeid = opts?.woeid ?? 1;
      const path = '/1.1/trends/place.json';
      const lane = activeLane();
      const txid = await txn.provider('GET', path);
      const res = await lane.fetchImpl(`https://api.x.com${path}?id=${woeid}`, {
        headers: buildHeaders({ cookies: lane.cookies, transactionId: txid }),
      });
      if (!res.ok) {
        throw new EngineError('FETCH_FAILED', `trends request failed (${res.status})`, res.status);
      }
      const data = (await res.json()) as Array<{
        trends?: Array<{ name?: string; url?: string; tweet_volume?: number | null }>;
      }>;
      const raw = data[0]?.trends ?? [];
      const out: Trend[] = [];
      for (let i = 0; i < raw.length; i++) {
        const tr = raw[i];
        if (!tr?.name) continue;
        const trend: Trend = { name: tr.name, rank: i + 1 };
        if (tr.url) trend.url = tr.url;
        if (tr.tweet_volume) trend.volume = `${tr.tweet_volume.toLocaleString()} posts`;
        out.push(trend);
      }
      return opts?.limit !== undefined ? out.slice(0, opts.limit) : out;
    },

    async article(tweetId) {
      const value = await call('TweetResultByRestId', tweetResultRequest({ tweetId }));
      return parseArticle(value);
    },

    async media(tweetId) {
      const value = await call('TweetResultByRestId', tweetResultRequest({ tweetId }));
      const result = findDict(value, 'result', true)[0];
      return extractTweetMedia(result);
    },

    async community(communityId, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call(
            'CommunityTweetsTimeline',
            communityTweetsRequest({ communityId, cursor }),
          );
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    async communityInfo(communityId) {
      const value = await call('CommunityByRestId', communityRequest({ communityId }));
      return parseCommunity(value);
    },

    archiveBookmarks(opts) {
      return archiveTimeline(
        async (cursor) => {
          const value = await call('Bookmarks', bookmarksRequest({ cursor, count: 40 }));
          return parseTimeline(value, { rich: true });
        },
        opts ?? {},
        sleep,
      );
    },

    archiveUserPosts: archiveUserPostsImpl,

    async archiveMyPosts(opts) {
      const handle = await me();
      if (!handle)
        throw new EngineError('INVALID_INPUT', 'could not determine your handle — pass --handle');
      return archiveUserPostsImpl(handle, opts);
    },

    archiveSearch(query, opts) {
      const product: SearchProduct = opts?.product ?? 'Top';
      // Search results reorder run-to-run and are not id-monotonic, so
      // membership-stop is unreliable. Always perform a full page-to-limit
      // sweep by passing opts without knownIds.
      return archiveTimeline(
        async (cursor) => {
          const value = await call('SearchTimeline', searchRequest({ query, product, cursor }));
          return parseTimeline(value, { rich: true });
        },
        { limit: opts?.limit, full: true },
        sleep,
      );
    },

    archiveList(listId, opts) {
      // List timelines are id-ordered so the normal incremental membership-stop
      // applies (same as bookmarks / user posts).
      return archiveTimeline(
        async (cursor) => {
          const value = await call('ListLatestTweetsTimeline', listRequest({ listId, cursor }));
          return parseTimeline(value, { rich: true });
        },
        opts ?? {},
        sleep,
      );
    },

    async likes(handle, opts) {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call('Likes', likesRequest({ userId: profile.id, cursor }));
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    archiveLikes: archiveLikesImpl,

    async feed(opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      const latest = opts?.following === true;
      return paginate(async (cursor) => {
        const req = homeTimelineRequest({ cursor, latest });
        const value = await call(req.op, req);
        return parseTimeline(value);
      }, limit);
    },

    archiveFeed(opts) {
      const latest = opts?.following === true;
      // The home feed reorders and injects content run-to-run — NOT id-monotonic.
      // Membership-stop is unreliable (same as archiveSearch): always do a full
      // page-to-limit sweep by passing { full: true, limit } and ignoring knownIds.
      return archiveTimeline(
        async (cursor) => {
          const req = homeTimelineRequest({ cursor, latest });
          const value = await call(req.op, req);
          return parseTimeline(value, { rich: true });
        },
        { limit: opts?.limit, full: true },
        sleep,
      );
    },

    async whoami() {
      const handle = await me();
      if (!handle) return null;
      return getUser(handle);
    },

    async bookmarkFolders() {
      const folders: BookmarkFolder[] = [];
      let cursor: string | undefined;
      const MAX_PAGES = 10;

      for (let page = 0; page < MAX_PAGES; page++) {
        const value = await call('BookmarkFoldersSlice', bookmarkFoldersRequest({ cursor }));
        const batch = parseBookmarkFolders(value);
        folders.push(...batch);

        // Advance cursor via slice_info.next_cursor (layout-drift safe via findDict).
        // findDict returns the bookmark_collections_slice object; its slice_info.next_cursor
        // is the pagination token (mirrors twitter-cli fetch_bookmark_folders).
        const sliceWrapper = findDict(value, 'bookmark_collections_slice', true)[0];
        const sliceInfo =
          sliceWrapper !== null && typeof sliceWrapper === 'object' && !Array.isArray(sliceWrapper)
            ? (sliceWrapper as Record<string, unknown>).slice_info
            : undefined;
        const nextCursor =
          sliceInfo !== null &&
          typeof sliceInfo === 'object' &&
          !Array.isArray(sliceInfo) &&
          typeof (sliceInfo as Record<string, unknown>).next_cursor === 'string'
            ? ((sliceInfo as Record<string, unknown>).next_cursor as string)
            : undefined;

        if (!nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
      }

      return folders;
    },

    async folderTimeline(folderId, opts) {
      const limit = opts?.limit ?? DEFAULT_LIMIT;
      return paginate(
        async (cursor) => {
          const value = await call(
            'BookmarkFolderTimeline',
            bookmarkFolderTimelineRequest({ folderId, cursor }),
          );
          return parseTimeline(value);
        },
        limit,
        opts?.stopAtId,
      );
    },

    archiveBookmarkFolder(folderId, opts) {
      return archiveTimeline(
        async (cursor) => {
          const value = await call(
            'BookmarkFolderTimeline',
            bookmarkFolderTimelineRequest({ folderId, count: 40, cursor }),
          );
          return parseTimeline(value, { rich: true });
        },
        opts ?? {},
        sleep,
      );
    },
  };

  function usersByHandle(op: OpName, handle: string, limit: number): Promise<UserPage> {
    return (async () => {
      const profile = await getUser(handle);
      if (!profile) throw new EngineError('NOT_FOUND', `user @${handle} not found`);
      return paginateUsers(async (cursor) => {
        const value = await call(op, userListRequest('user', { id: profile.id, cursor }));
        return parseUserTimeline(value);
      }, limit);
    })();
  }
}
