// x-client-transaction-id generator. Vendored + ported from
// Lqm1/x-client-transaction-id (MIT), adapted to Node: @std/encoding -> Buffer,
// crypto.subtle -> node:crypto. The byte-assembly is extracted into the pure
// `assembleTransactionId` so it can be unit-tested deterministically.
// Algorithm + constants: docs/ENGINE-RESEARCH.md §3.
import { createHash } from 'node:crypto';
import Cubic from './cubic.ts';
import type { XDocument } from './dom.ts';
import {
  AnimationFrameDataError,
  AnimationFrameNotFoundError,
  ClientTransactionNotInitializedError,
  IndicesNotInitializedError,
  KeyByteIndicesExtractionError,
  OnDemandFileFetchError,
  OnDemandFileUrlResolutionError,
  SiteVerificationKeyNotFoundError,
} from './errors.ts';
import { interpolate } from './interpolate.ts';
import { convertRotationToMatrix } from './rotation.ts';
import { X_WEB_ENTRY_REGEX, floatToHex, isOdd } from './utils.ts';

const ON_DEMAND_CHUNK_NAME = 'ondemand.s';
const INDICES_REGEX = /\(\w\[(\d{1,2})\],\s*16\)/g;
const ON_DEMAND_FILE_HASH_REGEX =
  /(\d+):\s*["']ondemand\.s["'][\s\S]*?\}\)\[e\]\s*\|\|\s*e\)\s*\+\s*["']\.["']\s*\+\s*\(\{[\s\S]*?\b\1:\s*["']([a-zA-Z0-9_-]+)["']/s;

const DEFAULT_KEYWORD = 'obfiowerehiring';
const ADDITIONAL_RANDOM_NUMBER = 3;
/** X's custom epoch (seconds) subtracted from Unix time. Stable since 2023. */
const EPOCH_SECONDS = 1682924400;

/** A lazy `import()` of the x-web signer chunk, relative to the importing module. */
const SIGN_CHUNK_IMPORT_REGEX = /import\(\s*[`'"](\.{1,2}\/[^`'"]*sign\.o-[A-Za-z0-9_-]+\.js)[`'"]/;
/**
 * A lazy `import()` whose module is run through its default export —
 * `import(`./DDz5hO08.js`).then(e=>e.default())`. Since 2026-11 the signer's
 * name is a bare hash, so this call shape (rare: one site in ~700 lazy imports
 * live) picks the candidates, and their content confirms which is the signer.
 */
const DEFAULT_CALL_IMPORT_REGEX =
  /import\(\s*[`'"](\.{1,2}\/[^`'"]+\.js)[`'"]\s*\)\s*\.then\(\s*(\w+)\s*=>\s*\2\.default\(\s*\)\s*\)/g;
/** Static relative imports of an ES module: `from"./assets/x.js"`. */
const STATIC_IMPORT_REGEX = /from\s*["'](\.{1,2}\/[^"']+\.js)["']/g;
/** Cap on unnamed candidate chunks fetched to check for the key-byte indices. */
const MAX_UNNAMED_SIGNER_CANDIDATES = 6;

/** Whether a chunk carries the key-byte index reads (`(e[4],16)`): the row index plus at least one key index. */
function hasKeyByteIndices(source: string): boolean {
  return [...source.matchAll(INDICES_REGEX)].length >= 2;
}

/**
 * Finds the x-web signer chunk — where the key-byte indices live since X
 * dropped `ondemand.s` from its shell (2026-09-25). Its name is content-hashed,
 * so it is discovered, not hardcoded: the shell names the entry module, and
 * either the entry or one of its static imports lazy-loads the signer. A
 * `sign.o-<hash>.js` name is taken as-is; since 2026-11 the name is a bare hash,
 * so default-export lazy imports are fetched and the one carrying the key-byte
 * indices wins. Returns null when the trail is missing, so the caller throws
 * the precise resolution error.
 */
export async function resolveSignChunkUrl(
  html: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const entryUrl = X_WEB_ENTRY_REGEX.exec(html)?.[0];
  if (entryUrl === undefined) return null;

  const read = async (url: string): Promise<string | null> => {
    try {
      const res = await fetchImpl(url);
      return res.ok ? await res.text() : null;
    } catch {
      return null;
    }
  };

  const tried = new Set<string>();
  // The signer referenced from one module: by its legacy name, else by content.
  const signerIn = async (source: string, moduleUrl: string): Promise<string | null> => {
    const named = SIGN_CHUNK_IMPORT_REGEX.exec(source)?.[1];
    if (named !== undefined) return new URL(named, moduleUrl).toString();
    for (const [, spec] of source.matchAll(DEFAULT_CALL_IMPORT_REGEX)) {
      if (spec === undefined) continue;
      const url = new URL(spec, moduleUrl).toString();
      if (tried.has(url) || tried.size >= MAX_UNNAMED_SIGNER_CANDIDATES) continue;
      tried.add(url);
      const candidate = await read(url);
      if (candidate !== null && hasKeyByteIndices(candidate)) return url;
    }
    return null;
  };

  const entry = await read(entryUrl);
  if (entry === null) return null;
  const direct = await signerIn(entry, entryUrl);
  if (direct !== null) return direct;

  for (const [, spec] of entry.matchAll(STATIC_IMPORT_REGEX)) {
    if (spec === undefined) continue;
    const moduleUrl = new URL(spec, entryUrl).toString();
    const source = await read(moduleUrl);
    const ref = source === null ? null : await signerIn(source, moduleUrl);
    if (ref !== null) return ref;
  }
  return null;
}

function resolveOnDemandFileUrlFromRuntime(runtimeSource: string): string | null {
  const match = ON_DEMAND_FILE_HASH_REGEX.exec(runtimeSource);
  if (!match) return null;
  return `https://abs.twimg.com/responsive-web/client-web/${ON_DEMAND_CHUNK_NAME}.${match[2]}a.js`;
}

/**
 * Pure byte-assembly of a transaction id: SHA-256 of the data string, then
 * `[rnd, ...([keyBytes | timeBytes(LE) | hash[0:16] | 3] XOR rnd)]` base64'd
 * without padding. `randomNum` is injectable so the assembly is testable.
 */
export async function assembleTransactionId(
  keyBytes: number[],
  animationKey: string,
  method: string,
  path: string,
  timeNow: number,
  randomNum?: number,
): Promise<string> {
  const timeNowBytes = [
    timeNow & 0xff,
    (timeNow >> 8) & 0xff,
    (timeNow >> 16) & 0xff,
    (timeNow >> 24) & 0xff,
  ];

  const data = `${method}!${path}!${timeNow}${DEFAULT_KEYWORD}${animationKey}`;
  const hashBytes = [...createHash('sha256').update(data, 'utf8').digest()];

  const rnd = randomNum ?? Math.floor(Math.random() * 256);
  const bytesArr = [
    ...keyBytes,
    ...timeNowBytes,
    ...hashBytes.slice(0, 16),
    ADDITIONAL_RANDOM_NUMBER,
  ];
  const out = Uint8Array.from([rnd, ...bytesArr.map((b) => b ^ rnd)]);
  return Buffer.from(out).toString('base64').replace(/=/g, '');
}

/** Number of `loading-x-anim-<n>` frames the animation key picks from. */
const ANIMATION_FRAME_COUNT = 4;

/**
 * The cubic-curve rows of one homepage loading animation frame: the
 * `loading-x-anim-<frameIndex>` SVG's second path, split on `C`. The frame is
 * picked by its exact id, not by position in a prefix match: since 2026-12 the
 * shell also carries `loading-x-anim-css` (a style) and `loading-x-anim-svgs`
 * (the frames' wrapper), which a prefix match counts as frames.
 */
export function animationRows(doc: XDocument, frameIndex: number): number[][] {
  const frameId = `loading-x-anim-${frameIndex}`;
  const frame = doc.querySelector(`[id='${frameId}']`);
  if (frame === null) {
    const found = Array.from(doc.querySelectorAll("[id^='loading-x-anim']")).map(
      (el) => el.getAttribute('id') ?? '',
    );
    throw new AnimationFrameNotFoundError(frameId, found);
  }
  const dAttr = frame.children[0]?.children[1]?.getAttribute('d') ?? null;
  if (dAttr === null) {
    throw new AnimationFrameDataError(0, `${frameId} has no animation path data.`);
  }
  return dAttr
    .substring(9)
    .split('C')
    .map((item) => {
      const cleaned = item.replace(/[^\d]+/g, ' ').trim();
      return cleaned === '' ? [] : cleaned.split(/\s+/).map((str) => Number.parseInt(str, 10));
    });
}

/** Generates the x-client-transaction-id header value for X GraphQL requests. */
export class ClientTransaction {
  private homePageDocument: XDocument;
  private rowIndex: number | null = null;
  private keyByteIndices: number[] | null = null;
  private key: string | null = null;
  private keyBytes: number[] | null = null;
  private animationKey: string | null = null;
  private isInitialized = false;

  constructor(homePageDocument: XDocument) {
    this.homePageDocument = homePageDocument;
  }

  static async create(homePageDocument: XDocument): Promise<ClientTransaction> {
    const instance = new ClientTransaction(homePageDocument);
    await instance.initialize();
    return instance;
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;
    [this.rowIndex, this.keyByteIndices] = await this.getIndices();
    this.key = this.getKey();
    this.keyBytes = getKeyBytes(this.key);
    this.animationKey = this.getAnimationKey(this.keyBytes);
    this.isInitialized = true;
  }

  private async getIndices(): Promise<[number, number[]]> {
    const onDemandFileUrl = await this.getIndicesSourceUrl();
    const onDemandFileResponse = await fetch(onDemandFileUrl);
    if (!onDemandFileResponse.ok) {
      throw new OnDemandFileFetchError(
        onDemandFileUrl,
        onDemandFileResponse.status,
        onDemandFileResponse.statusText,
      );
    }
    const responseText = await onDemandFileResponse.text();

    const indices: number[] = [];
    INDICES_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = INDICES_REGEX.exec(responseText);
    while (match !== null) {
      if (match[1] !== undefined) indices.push(Number.parseInt(match[1], 10));
      match = INDICES_REGEX.exec(responseText);
    }
    if (!indices.length) throw new KeyByteIndicesExtractionError();
    return [indices[0] ?? 0, indices.slice(1)];
  }

  /** The legacy `ondemand.s` chunk if the shell names one, else the x-web signer. */
  private async getIndicesSourceUrl(): Promise<string> {
    try {
      return this.getOnDemandFileUrl();
    } catch (error) {
      const signUrl = await resolveSignChunkUrl(this.homePageDocument.documentElement.outerHTML);
      if (signUrl !== null) return signUrl;
      throw error;
    }
  }

  private getOnDemandFileUrl(): string {
    const doc = this.homePageDocument;
    const runtimeSources = Array.from(doc.querySelectorAll('script'))
      .map((script) => script.textContent || '')
      .filter((text) => text.includes(ON_DEMAND_CHUNK_NAME));
    runtimeSources.push(doc.documentElement.outerHTML);

    for (const runtimeSource of runtimeSources) {
      const url = resolveOnDemandFileUrlFromRuntime(runtimeSource);
      if (url) return url;
    }
    throw new OnDemandFileUrlResolutionError();
  }

  private getKey(): string {
    const element = this.homePageDocument.querySelector("[name='twitter-site-verification']");
    const content = element ? (element.getAttribute('content') ?? '') : '';
    if (!content) throw new SiteVerificationKeyNotFoundError();
    return content;
  }

  private solve(value: number, minVal: number, maxVal: number, rounding: boolean): number {
    const result = (value * (maxVal - minVal)) / 255 + minVal;
    return rounding ? Math.floor(result) : Math.round(result * 100) / 100;
  }

  private animate(frames: number[], targetTime: number): string {
    const fromColor = frames.slice(0, 3).concat(1).map(Number);
    const toColor = frames.slice(3, 6).concat(1).map(Number);
    const fromRotation = [0.0];
    const toRotation = [this.solve(frames[6] ?? 0, 60.0, 360.0, true)];

    const curves = frames
      .slice(7)
      .map((item, counter) => this.solve(item, isOdd(counter), 1.0, false));

    const val = new Cubic(curves).getValue(targetTime);
    const color = interpolate(fromColor, toColor, val).map((value) => (value > 0 ? value : 0));
    const rotation = interpolate(fromRotation, toRotation, val);
    const matrix = convertRotationToMatrix(rotation[0] ?? 0);

    const strArr: string[] = color.slice(0, -1).map((value) => Math.round(value).toString(16));
    for (const value of matrix) {
      let rounded = Math.round(value * 100) / 100;
      if (rounded < 0) rounded = -rounded;
      const hexValue = floatToHex(rounded);
      strArr.push(hexValue.startsWith('.') ? `0${hexValue}`.toLowerCase() : hexValue || '0');
    }
    strArr.push('0', '0');
    return strArr.join('').replace(/[.-]/g, '');
  }

  private getAnimationKey(keyBytes: number[]): string {
    const totalTime = 4096;
    if (this.rowIndex == null || this.keyByteIndices == null) {
      throw new IndicesNotInitializedError();
    }

    const rowIndex = (keyBytes[this.rowIndex] ?? 0) % 16;
    let frameTime = this.keyByteIndices.reduce((acc, idx) => acc * ((keyBytes[idx] ?? 0) % 16), 1);
    frameTime = Math.round(frameTime / 10) * 10;

    const frameIndex = (keyBytes[5] ?? 0) % ANIMATION_FRAME_COUNT;
    const rows = animationRows(this.homePageDocument, frameIndex);
    const frameRow = rows[rowIndex];
    if (!frameRow) {
      throw new AnimationFrameDataError(
        rowIndex,
        `loading-x-anim-${frameIndex} has only ${rows.length} rows.`,
      );
    }

    return this.animate(frameRow, frameTime / totalTime);
  }

  /** Generates a transaction id for the given (method, path). Requires initialize(). */
  async generateTransactionId(method: string, path: string, timeNow?: number): Promise<string> {
    if (!this.isInitialized || this.keyBytes == null || this.animationKey == null) {
      throw new ClientTransactionNotInitializedError();
    }
    const t = timeNow ?? Math.floor((Date.now() - EPOCH_SECONDS * 1000) / 1000);
    return assembleTransactionId(this.keyBytes, this.animationKey, method, path, t);
  }
}

function getKeyBytes(key: string): number[] {
  return Array.from(Buffer.from(key, 'base64'));
}

export default ClientTransaction;
