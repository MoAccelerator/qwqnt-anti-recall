import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import {
  RICH_MEDIA_DOWNLOAD_TYPE,
  RICH_MEDIA_THUMB_SIZE,
  triggerDownloadRichMedia,
  triggerDownloadRichMediaInVisit,
  waitForNativeDownload,
} from './nativeMedia';

const LEGACY_IMAGE_ORIGIN = 'https://gchat.qpic.cn';
const NT_IMAGE_ORIGIN = 'https://multimedia.nt.qq.com.cn';
const DEFAULT_RKEY_FALLBACK_URLS = ['https://llob.linyuchen.net/rkey', 'https://rkey.furrycloud.top'];
const RKEY_FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 5000;
const RKEY_TIMEOUT_MS = 3000;

export interface RKeyData {
  group_rkey: string;
  private_rkey: string;
  expired_time: number;
}

export interface ImageRecoveryResult {
  recovered: boolean;
  elementId: string;
  resolvedPath?: string;
  source: 'local-ori' | 'backup' | 'native-visit-ori' | 'native-visit-thumb' | 'native-msg' | 'http' | 'local-thumb' | 'none';
}

export interface RecoverMessageOptions {
  waitBudgetMs?: number;
  preferredPeerId?: number;
  preferNativeMsgFirst?: boolean;
  onLateComplete?: (results: ImageRecoveryResult[]) => void;
}

const IMAGE_EXTS = ['.jpg', '.png', '.gif', '.webp', '.jpeg', '.bmp'];

export function detectImageExt(buf: Buffer): string | null {
  if (!buf || buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }

  // GIF87a / GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return '.gif';
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return '.webp';
  }

  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 54) {
    return '.bmp';
  }

  // AVIF / HEIF / HEIC: ....ftyp
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand.startsWith('avi') || brand.startsWith('mif') || brand.startsWith('hei') || brand.startsWith('heix')) {
      return '.avif';
    }
  }

  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return '.tiff';
  }

  // ICO: 00 00 01 00
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return '.ico';
  }

  // JPEG XL codestream or container
  if (
    (buf[0] === 0xff && buf[1] === 0x0a) ||
    (buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x00 &&
      buf[3] === 0x0c &&
      buf[4] === 0x4a &&
      buf[5] === 0x58 &&
      buf[6] === 0x4c &&
      buf[7] === 0x20)
  ) {
    return '.jxl';
  }

  return null;
}

export function isValidImageBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 32) return false;
  return detectImageExt(buf) !== null;
}

export function isValidImageFile(filePath: string | undefined | null): boolean {
  if (!filePath || typeof filePath !== 'string') return false;
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 32) return false;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(Math.min(64, st.size));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return read >= 12 && detectImageExt(head.subarray(0, read)) !== null;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function normalizeRkeyParam(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('&rkey=')) return trimmed;
  if (trimmed.startsWith('?rkey=')) return `&${trimmed.slice(1)}`;
  if (trimmed.startsWith('rkey=')) return `&${trimmed}`;
  return `&rkey=${trimmed}`;
}

export function parseRkeyResponse(json: any): RKeyData | null {
  if (!json || typeof json !== 'object') return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const direct = json?.data && !Array.isArray(json.data) && typeof json.data === 'object' ? json.data : json;

  if (typeof direct?.private_rkey === 'string' || typeof direct?.group_rkey === 'string') {
    const privateRkey = normalizeRkeyParam(direct.private_rkey);
    const groupRkey = normalizeRkeyParam(direct.group_rkey);
    if (privateRkey || groupRkey) {
      let expired = Number(direct.expired_time ?? 0);
      if (expired > 1e12) expired = Math.floor(expired / 1000);
      if (!Number.isFinite(expired) || expired <= nowSec) expired = nowSec + 3000;
      return {
        private_rkey: privateRkey,
        group_rkey: groupRkey,
        expired_time: expired,
      };
    }
  }

  // NapCat nc_get_rkey / Lagrange list format: { data: [{ type: 'private'|'group'|10|20, rkey, time|created_at, ttl }] }
  const arr = Array.isArray(json)
    ? json
    : Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.rkeys)
        ? json.rkeys
        : null;

  if (arr) {
    let privateRkey = '';
    let groupRkey = '';
    let minExpire = Number.POSITIVE_INFINITY;

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rk = normalizeRkeyParam(item.rkey);
      if (!rk) continue;
      const typeVal = String(item.type ?? '').toLowerCase();
      if (typeVal === 'private' || typeVal === 'c2c' || typeVal === '10') privateRkey = rk;
      else if (typeVal === 'group' || typeVal === '20') groupRkey = rk;

      const baseTime = Number(item.time ?? item.created_at ?? nowSec);
      const ttl = Number(item.ttl ?? 3600);
      if (Number.isFinite(baseTime) && Number.isFinite(ttl) && ttl > 0) {
        const exp = (baseTime > 1e12 ? Math.floor(baseTime / 1000) : baseTime) + ttl;
        if (exp < minExpire) minExpire = exp;
      }
    }

    if (privateRkey || groupRkey) {
      return {
        private_rkey: privateRkey,
        group_rkey: groupRkey,
        expired_time: Number.isFinite(minExpire) && minExpire > nowSec ? minExpire : nowSec + 3000,
      };
    }
  }

  return null;
}

class RKeyManager {
  private customUrl = '';
  private rkeyData: RKeyData = { group_rkey: '', private_rkey: '', expired_time: 0 };
  private endpointFailUntil = new Map<string, number>();
  private inFlight: Promise<RKeyData> | null = null;
  private log: (...args: unknown[]) => void;

  constructor(log: (...args: unknown[]) => void) {
    this.log = log;
  }

  setCustomUrl(url: string): void {
    const trimmed = (url ?? '').trim();
    if (trimmed !== this.customUrl) {
      this.customUrl = trimmed;
      this.endpointFailUntil.clear();
      this.rkeyData.expired_time = 0;
    }
  }

  async getRkey(): Promise<RKeyData> {
    const nowSec = Date.now() / 1000;
    if ((this.rkeyData.group_rkey || this.rkeyData.private_rkey) && nowSec < this.rkeyData.expired_time - 60) {
      return this.rkeyData;
    }
    if (this.inFlight) return await this.inFlight;

    this.inFlight = this.refreshRkey().finally(() => {
      this.inFlight = null;
    });
    return await this.inFlight;
  }

  private async refreshRkey(): Promise<RKeyData> {
    const urls = this.customUrl
      ? [this.customUrl, ...DEFAULT_RKEY_FALLBACK_URLS.filter(u => u !== this.customUrl)]
      : DEFAULT_RKEY_FALLBACK_URLS;

    const now = Date.now();
    for (const url of urls) {
      const failUntil = this.endpointFailUntil.get(url) ?? 0;
      if (now < failUntil) continue;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), RKEY_TIMEOUT_MS);
        try {
          const res = await fetch(url, { signal: controller.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          const parsed = parseRkeyResponse(json);
          if (!parsed) throw new Error('invalid rkey response format');
          this.rkeyData = parsed;
          this.endpointFailUntil.delete(url);
          this.log('Updated rkey from', url);
          return this.rkeyData;
        } finally {
          clearTimeout(timer);
        }
      } catch (e: any) {
        this.endpointFailUntil.set(url, now + RKEY_FAIL_COOLDOWN_MS);
        this.log('RKey fetch failed (will cool down 5m):', url, e?.message ?? String(e));
      }
    }

    return this.rkeyData;
  }
}

export class ImageRecoveryManager {
  private rkeyManager: RKeyManager;
  private dataDir: string;
  private imagesDir: string;
  private saveImagesToDataDir = false;
  private inFlight = new Map<string, Promise<ImageRecoveryResult>>();
  private preDownloadQueue: Array<{ msgRecord: any; el: any }> = [];
  private preDownloading = 0;
  private preDownloadedKeys = new Set<string>();
  private log: (...args: unknown[]) => void;

  constructor(dataDir: string, log?: (...args: unknown[]) => void) {
    this.dataDir = dataDir;
    this.imagesDir = path.join(dataDir, 'images');
    this.log = log ?? ((...args: unknown[]) => console.log('\x1B[32m%s\x1B[0m', 'Anti-Recall:', ...args));
    this.rkeyManager = new RKeyManager(this.log);
  }

  configure(opts: { saveImagesToDataDir: boolean; rkeyServerUrl?: string }): void {
    this.saveImagesToDataDir = Boolean(opts.saveImagesToDataDir);
    this.rkeyManager.setCustomUrl(opts.rkeyServerUrl ?? '');
  }

  getImagesDir(): string {
    return this.imagesDir;
  }

  /**
   * Non-blocking background pre-download for incoming images (when enabled in settings).
   */
  enqueuePreDownload(msgRecord: any): void {
    if (!Array.isArray(msgRecord?.elements)) return;
    const msgId = String(msgRecord?.msgId ?? '');
    if (!msgId) return;

    for (const el of msgRecord.elements) {
      if (!el?.picElement || !el?.elementId) continue;
      const key = `${msgId}:${el.elementId}`;
      if (this.preDownloadedKeys.has(key)) continue;

      const sp = el.picElement.sourcePath;
      if (isValidImageFile(sp)) continue;

      this.preDownloadedKeys.add(key);
      if (this.preDownloadedKeys.size > 5000) {
        const first = this.preDownloadedKeys.values().next().value;
        if (first) this.preDownloadedKeys.delete(first);
      }

      if (this.preDownloadQueue.length >= 60) this.preDownloadQueue.shift();
      this.preDownloadQueue.push({ msgRecord, el });
    }

    this.pumpPreDownloadQueue();
  }

  private pumpPreDownloadQueue(): void {
    const MAX_CONCURRENT = 3;
    while (this.preDownloading < MAX_CONCURRENT && this.preDownloadQueue.length > 0) {
      const task = this.preDownloadQueue.shift();
      if (!task) break;
      this.preDownloading++;

      const fileSizeNum = Number(task.el?.picElement?.fileSize ?? 0);
      // Download original for images <= 3MB, or 720p thumb for huge images to save bandwidth
      const useOriginal = !Number.isFinite(fileSizeNum) || fileSizeNum <= 3 * 1024 * 1024;
      const downType = useOriginal ? RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL : RICH_MEDIA_DOWNLOAD_TYPE.THUMB;
      const thumbSize = useOriginal ? RICH_MEDIA_THUMB_SIZE.DEFAULT : RICH_MEDIA_THUMB_SIZE.LARGE;

      const watchPaths = this.buildWatchPaths(task.el.picElement);
      const started = triggerDownloadRichMedia(task.msgRecord, task.el, downType, thumbSize);
      if (!started) {
        this.preDownloading--;
        continue;
      }

      void waitForNativeDownload({
        msgId: String(task.msgRecord.msgId),
        elementId: String(task.el.elementId),
        watchPaths,
        isValidFile: isValidImageFile,
        timeoutMs: 4000,
      })
        .catch(() => {})
        .finally(() => {
          this.preDownloading--;
          this.pumpPreDownloadQueue();
        });
    }
  }

  /**
   * Recovers all picElements in msgRecord in parallel with an optional inline wait budget.
   */
  async recoverMessageImages(
    msgRecord: any,
    opts?: RecoverMessageOptions,
  ): Promise<{ completed: boolean; results: ImageRecoveryResult[] }> {
    if (!Array.isArray(msgRecord?.elements)) {
      return { completed: true, results: [] };
    }

    const picEntries: Array<{ el: any; idx: number }> = [];
    for (let idx = 0; idx < msgRecord.elements.length; idx++) {
      const el = msgRecord.elements[idx];
      if (el?.picElement) picEntries.push({ el, idx });
    }

    if (picEntries.length === 0) {
      return { completed: true, results: [] };
    }

    const allPromise = Promise.all(
      picEntries.map(({ el, idx }) => this.recoverSinglePicElement(msgRecord, el, idx, opts)),
    );

    const waitBudgetMs = opts?.waitBudgetMs;
    if (!waitBudgetMs || waitBudgetMs <= 0) {
      const results = await allPromise;
      return { completed: true, results };
    }

    let timedOut = false;
    const raceResult = await Promise.race([
      allPromise.then(results => ({ done: true as const, results })),
      new Promise<{ done: false }>(resolve =>
        setTimeout(() => {
          timedOut = true;
          resolve({ done: false });
        }, waitBudgetMs),
      ),
    ]);

    if (raceResult.done) {
      return { completed: true, results: raceResult.results };
    }

    // Ensure thumbPath is at least a valid Map (not {}) even before background download completes
    for (const { el } of picEntries) {
      this.ensureThumbPathIsMap(el.picElement);
    }

    if (timedOut && opts?.onLateComplete) {
      void allPromise
        .then(results => {
          if (results.some(r => r.recovered)) {
            opts.onLateComplete?.(results);
          }
        })
        .catch(() => {});
    }

    return { completed: false, results: [] };
  }

  private async recoverSinglePicElement(
    msgRecord: any,
    el: any,
    idx: number,
    opts?: RecoverMessageOptions,
  ): Promise<ImageRecoveryResult> {
    const pic = el?.picElement;
    const msgId = String(msgRecord?.msgId ?? '');
    const elementId = String(el?.elementId ?? '');
    if (!pic) return { recovered: false, elementId, source: 'none' };

    const dedupKey = `${msgId}:${elementId || idx}:${pic.md5HexStr || pic.sourcePath || idx}`;
    const existingTask = this.inFlight.get(dedupKey);
    if (existingTask) {
      const res = await existingTask;
      if (res.recovered && res.resolvedPath) {
        this.applyResolvedPicState(pic, msgId, idx, res.resolvedPath);
      } else {
        this.ensureThumbPathIsMap(pic);
      }
      return res;
    }

    const task = this.executeRecoveryPipeline(msgRecord, el, idx, opts).finally(() => {
      this.inFlight.delete(dedupKey);
    });
    this.inFlight.set(dedupKey, task);

    const result = await task;
    if (result.recovered && result.resolvedPath) {
      this.applyResolvedPicState(pic, msgId, idx, result.resolvedPath);
    } else {
      this.ensureThumbPathIsMap(pic);
    }
    return result;
  }

  private async executeRecoveryPipeline(
    msgRecord: any,
    el: any,
    idx: number,
    opts?: RecoverMessageOptions,
  ): Promise<ImageRecoveryResult> {
    const pic = el.picElement;
    const msgId = String(msgRecord?.msgId ?? '');
    const elementId = String(el?.elementId ?? '');
    const originalSourcePath = typeof pic.sourcePath === 'string' ? pic.sourcePath : '';

    // Tier 0a: Original sourcePath already exists and is a valid image
    if (isValidImageFile(originalSourcePath)) {
      if (this.saveImagesToDataDir) {
        this.copyFileToBackupDir(originalSourcePath, msgId, idx, pic);
      }
      return { recovered: true, elementId, resolvedPath: originalSourcePath, source: 'local-ori' };
    }

    // Tier 0b: Previously backed up copy in dataDir/images/
    const backupPath = this.findBackupImage(msgId, idx, pic);
    if (backupPath) {
      const restored = this.restoreFileToSourcePath(backupPath, originalSourcePath);
      this.log('Restored recalled image from data dir backup:', backupPath);
      return { recovered: true, elementId, resolvedPath: restored, source: 'backup' };
    }

    // Scan local QQNT Thumb/OriTemp cache beforehand so we know what fallback exists
    const localCandidates = this.scanLocalQqCandidates(pic);

    // Tier 1: Native QQNT kernel download (uses QQNT's own internal GetDownloadRKey — zero external server!)
    const watchPaths = this.buildWatchPaths(pic);
    const nativeAttempts: Array<{
      mode: 'visit' | 'msg';
      downType: number;
      thumbSize: number;
      timeoutMs: number;
      source: ImageRecoveryResult['source'];
    }> = opts?.preferNativeMsgFirst
      ? [
          { mode: 'msg', downType: RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 3500, source: 'native-msg' },
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 4500, source: 'native-visit-ori' },
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: RICH_MEDIA_THUMB_SIZE.LARGE, timeoutMs: 3500, source: 'native-visit-thumb' },
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 3000, source: 'native-visit-thumb' },
        ]
      : [
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 4500, source: 'native-visit-ori' },
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: RICH_MEDIA_THUMB_SIZE.LARGE, timeoutMs: 3500, source: 'native-visit-thumb' },
          { mode: 'visit', downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 3000, source: 'native-visit-thumb' },
          { mode: 'msg', downType: RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL, thumbSize: RICH_MEDIA_THUMB_SIZE.DEFAULT, timeoutMs: 2500, source: 'native-msg' },
        ];

    for (const attempt of nativeAttempts) {
      // If we already have a high-res local thumb (_0 or _720), only try downloading ORIGINAL natively, skip thumb download
      if (attempt.downType === RICH_MEDIA_DOWNLOAD_TYPE.THUMB && (localCandidates.best0 || localCandidates.best720)) {
        break;
      }

      // Only watch paths that did not already exist as valid images before this attempt,
      // and prefer paths matching the requested downloadType so an old low-res thumb doesn't short-circuit an original download.
      const preExisting = new Set(watchPaths.filter(p => isValidImageFile(p)));
      const attemptWatchPaths = watchPaths.filter(p => {
        if (preExisting.has(p)) return false;
        const base = path.basename(p).toLowerCase();
        if (attempt.downType === RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL) {
          return !base.includes('_198.') && !base.includes('_720.');
        }
        return true;
      });

      const waitPromise = waitForNativeDownload({
        msgId,
        elementId,
        watchPaths: attemptWatchPaths.length > 0 ? attemptWatchPaths : watchPaths.filter(p => !preExisting.has(p)),
        isValidFile: isValidImageFile,
        timeoutMs: attempt.timeoutMs,
      });

      const triggered =
        attempt.mode === 'visit'
          ? triggerDownloadRichMediaInVisit(msgRecord, el, attempt.downType, attempt.thumbSize, opts?.preferredPeerId)
          : triggerDownloadRichMedia(msgRecord, el, attempt.downType, attempt.thumbSize, opts?.preferredPeerId);

      if (!triggered) continue;

      const outcome = await waitPromise;
      if (outcome.ok && outcome.filePath && isValidImageFile(outcome.filePath)) {
        const finalPath = this.restoreFileToSourcePath(outcome.filePath, originalSourcePath);
        if (this.saveImagesToDataDir) {
          this.copyFileToBackupDir(finalPath, msgId, idx, pic);
        }
        this.log(`Native download succeeded (${attempt.source}) msgId=${msgId} ->`, finalPath);
        return { recovered: true, elementId, resolvedPath: finalPath, source: attempt.source };
      }
    }

    // Tier 2: Direct HTTP download (supports built-in rkey, custom RKey server, legacy URLs, and MD5 fallback)
    const httpBuf = await this.tryHttpDownload(pic);
    if (httpBuf && isValidImageBuffer(httpBuf)) {
      const targetPath = this.writeImageBuffer(httpBuf, originalSourcePath, msgId, idx, pic);
      if (targetPath) {
        if (this.saveImagesToDataDir) {
          this.saveBufferToBackupDir(httpBuf, msgId, idx, pic, targetPath);
        }
        this.log(`HTTP download succeeded msgId=${msgId} ->`, targetPath);
        return { recovered: true, elementId, resolvedPath: targetPath, source: 'http' };
      }
    }

    // Tier 3: Rescue from any existing local QQNT Thumb / Temp cache (re-scan in case QQ wrote it concurrently)
    const freshLocal = this.scanLocalQqCandidates(pic);
    const rescuePath =
      freshLocal.bestOri ??
      freshLocal.best0 ??
      freshLocal.best720 ??
      freshLocal.best198 ??
      localCandidates.bestOri ??
      localCandidates.best0 ??
      localCandidates.best720 ??
      localCandidates.best198;

    if (rescuePath && isValidImageFile(rescuePath)) {
      const finalPath = this.restoreFileToSourcePath(rescuePath, originalSourcePath);
      if (this.saveImagesToDataDir) {
        this.copyFileToBackupDir(finalPath, msgId, idx, pic);
      }
      this.log(`Recovered recalled image from local QQ thumb cache msgId=${msgId}:`, rescuePath);
      return { recovered: true, elementId, resolvedPath: finalPath, source: 'local-thumb' };
    }

    this.log(`Unable to recover image msgId=${msgId} elementId=${elementId} sourcePath=${originalSourcePath}`);
    return { recovered: false, elementId, source: 'none' };
  }

  private applyResolvedPicState(pic: any, msgId: string, idx: number, resolvedPath: string): void {
    const local = this.scanLocalQqCandidates(pic);

    const bestPrimary = isValidImageFile(resolvedPath)
      ? resolvedPath
      : isValidImageFile(pic.sourcePath)
        ? pic.sourcePath
        : (this.saveImagesToDataDir ? this.findBackupImage(msgId, idx, pic) : null) ??
          local.bestOri ??
          local.best0 ??
          local.best720 ??
          local.best198;

    if (!bestPrimary) {
      this.ensureThumbPathIsMap(pic);
      return;
    }

    pic.sourcePath = bestPrimary;
    const path0 = local.best0 && isValidImageFile(local.best0) ? local.best0 : bestPrimary;
    const path720 = local.best720 && isValidImageFile(local.best720) ? local.best720 : bestPrimary;
    const path198 = local.best198 && isValidImageFile(local.best198) ? local.best198 : path720;

    pic.thumbPath = new Map<number, string>([
      [0, path0],
      [198, path198],
      [720, path720],
    ]);
    pic.transferStatus = 2;
    pic.invalidState = 0;
  }

  private ensureThumbPathIsMap(pic: any): void {
    if (!pic || typeof pic !== 'object') return;
    if (pic.thumbPath instanceof Map) return;

    const map = new Map<number, string>();
    if (pic.thumbPath && typeof pic.thumbPath === 'object' && !Array.isArray(pic.thumbPath)) {
      for (const [k, v] of Object.entries(pic.thumbPath)) {
        const nk = Number(k);
        if (Number.isFinite(nk) && typeof v === 'string' && isValidImageFile(v)) {
          map.set(nk, v);
        }
      }
    }
    pic.thumbPath = map;
  }

  private buildWatchPaths(pic: any): string[] {
    const set = new Set<string>();
    const sp = typeof pic?.sourcePath === 'string' ? pic.sourcePath : '';
    if (sp) set.add(sp);

    if (pic?.thumbPath instanceof Map) {
      for (const v of pic.thumbPath.values()) {
        if (typeof v === 'string' && v) set.add(v);
      }
    } else if (pic?.thumbPath && typeof pic.thumbPath === 'object') {
      for (const v of Object.values(pic.thumbPath)) {
        if (typeof v === 'string' && v) set.add(v);
      }
    }

    const md5List = [pic?.md5HexStr, pic?.originImageMd5]
      .filter((x): x is string => typeof x === 'string' && x.length >= 16)
      .map(x => x.toLowerCase());

    if (sp) {
      const dir = path.dirname(sp);
      const ext = path.extname(sp) || '.jpg';
      const parentDir = path.dirname(dir);
      const thumbDir = /[\\/]ori$/i.test(dir) ? path.join(parentDir, 'Thumb') : path.join(dir, '..', 'Thumb');
      const baseNameNoExt = path.basename(sp, ext);
      const stems = new Set<string>([...md5List, baseNameNoExt]);

      for (const stem of stems) {
        if (!stem) continue;
        for (const suffix of ['_0', '_720', '_198']) {
          set.add(path.join(thumbDir, `${stem}${suffix}${ext}`));
          for (const altExt of IMAGE_EXTS) {
            if (altExt !== ext) set.add(path.join(thumbDir, `${stem}${suffix}${altExt}`));
          }
        }
        // Some QQNT builds also write directly into Pic/YYYY-MM/<md5>_0.jpeg or <md5>.png
        set.add(path.join(parentDir, `${stem}${ext}`));
        set.add(path.join(parentDir, `${stem}_0${ext}`));
        set.add(path.join(parentDir, `${stem}_720${ext}`));
      }
    }

    return [...set];
  }

  private scanLocalQqCandidates(pic: any): {
    bestOri?: string;
    best0?: string;
    best720?: string;
    best198?: string;
  } {
    const out: { bestOri?: string; best0?: string; best720?: string; best198?: string } = {};
    const sp = typeof pic?.sourcePath === 'string' ? pic.sourcePath : '';

    if (isValidImageFile(sp)) out.bestOri = sp;

    // Check existing thumbPath map/object first
    const checkThumbEntry = (k: string | number, v: unknown) => {
      if (typeof v !== 'string' || !isValidImageFile(v)) return;
      const nk = Number(k);
      if (nk === 0 && !out.best0) out.best0 = v;
      else if (nk === 720 && !out.best720) out.best720 = v;
      else if (nk === 198 && !out.best198) out.best198 = v;
      else if (!out.best0) out.best0 = v;
    };

    if (pic?.thumbPath instanceof Map) {
      for (const [k, v] of pic.thumbPath.entries()) checkThumbEntry(k, v);
    } else if (pic?.thumbPath && typeof pic.thumbPath === 'object') {
      for (const [k, v] of Object.entries(pic.thumbPath)) checkThumbEntry(k, v);
    }

    // Check derived QQNT Thumb / OriTemp / parent directory paths (prefer larger file within same tier)
    const sizeOf = (p?: string): number => {
      if (!p) return -1;
      try {
        return fs.statSync(p).size;
      } catch {
        return -1;
      }
    };
    for (const candidate of this.buildWatchPaths(pic)) {
      if (candidate === sp) continue;
      if (!isValidImageFile(candidate)) continue;
      const candSize = sizeOf(candidate);
      const lower = path.basename(candidate).toLowerCase();
      if (lower.includes('_0.')) {
        if (candSize > sizeOf(out.best0)) out.best0 = candidate;
      } else if (lower.includes('_720.')) {
        if (candSize > sizeOf(out.best720)) out.best720 = candidate;
      } else if (lower.includes('_198.')) {
        if (candSize > sizeOf(out.best198)) out.best198 = candidate;
      } else if (candSize > sizeOf(out.bestOri)) {
        out.bestOri = candidate;
      }
    }

    return out;
  }

  private findBackupImage(msgId: string, idx: number, pic: any): string | null {
    if (!fs.existsSync(this.imagesDir)) return null;
    try {
      const files = fs.readdirSync(this.imagesDir);
      const exactPrefix = `${msgId}_${idx}_`;
      for (const f of files) {
        if (f.startsWith(exactPrefix)) {
          const full = path.join(this.imagesDir, f);
          if (isValidImageFile(full)) return full;
        }
      }

      const md5 = typeof pic?.md5HexStr === 'string' ? pic.md5HexStr.toLowerCase() : '';
      if (md5.length >= 16) {
        const needle = `_${md5.slice(0, 32)}`;
        for (const f of files) {
          if (f.toLowerCase().includes(needle)) {
            const full = path.join(this.imagesDir, f);
            if (isValidImageFile(full)) return full;
          }
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private restoreFileToSourcePath(validSrcPath: string, targetSourcePath: string): string {
    if (!targetSourcePath || targetSourcePath === validSrcPath) return validSrcPath;
    if (isValidImageFile(targetSourcePath)) return targetSourcePath;

    try {
      fs.mkdirSync(path.dirname(targetSourcePath), { recursive: true });
      fs.copyFileSync(validSrcPath, targetSourcePath);
      if (isValidImageFile(targetSourcePath)) return targetSourcePath;
    } catch (e) {
      this.log('Could not copy image to original sourcePath, using direct path:', validSrcPath, e);
    }
    return validSrcPath;
  }

  private getBackupOutputPath(msgId: string, idx: number, pic: any, refPath: string, detectedExt?: string | null): string {
    const ext = detectedExt || path.extname(refPath) || path.extname(String(pic?.fileName ?? '')) || '.jpg';
    const rawBase =
      (typeof pic?.md5HexStr === 'string' && pic.md5HexStr.trim()) ||
      path.basename(refPath || String(pic?.fileName ?? 'pic'), path.extname(refPath || String(pic?.fileName ?? 'pic')));
    const safeBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'pic';
    return path.join(this.imagesDir, `${msgId}_${idx}_${safeBase}${ext}`);
  }

  private copyFileToBackupDir(srcFile: string, msgId: string, idx: number, pic: any): void {
    try {
      if (!isValidImageFile(srcFile)) return;
      fs.mkdirSync(this.imagesDir, { recursive: true });
      const out = this.getBackupOutputPath(msgId, idx, pic, srcFile);
      if (!isValidImageFile(out)) {
        fs.copyFileSync(srcFile, out);
        this.log('Saved recalled image to data dir:', out);
      }
    } catch (e) {
      this.log('Failed to copy image to data dir:', e);
    }
  }

  private saveBufferToBackupDir(buf: Buffer, msgId: string, idx: number, pic: any, refPath: string): void {
    try {
      if (!isValidImageBuffer(buf)) return;
      fs.mkdirSync(this.imagesDir, { recursive: true });
      const out = this.getBackupOutputPath(msgId, idx, pic, refPath, detectImageExt(buf));
      if (!isValidImageFile(out)) {
        fs.writeFileSync(out, buf);
        this.log('Saved recalled image to data dir:', out);
      }
    } catch (e) {
      this.log('Failed to save image buffer to data dir:', e);
    }
  }

  private writeImageBuffer(buf: Buffer, sourcePath: string, msgId: string, idx: number, pic: any): string | null {
    const ext = detectImageExt(buf) ?? '.jpg';
    const fallbackPath = this.getBackupOutputPath(msgId, idx, pic, sourcePath, ext);
    const target = sourcePath || fallbackPath;

    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      if (isValidImageFile(target)) return target;
    } catch (e) {
      this.log('Failed writing to sourcePath, falling back to imagesDir:', target, e);
    }

    try {
      fs.mkdirSync(this.imagesDir, { recursive: true });
      fs.writeFileSync(fallbackPath, buf);
      if (isValidImageFile(fallbackPath)) return fallbackPath;
    } catch (e) {
      this.log('Failed writing fallback image:', fallbackPath, e);
    }
    return null;
  }

  private async buildHttpCandidateUrls(pic: any): Promise<string[]> {
    const urls: string[] = [];
    const originImageUrl = typeof pic?.originImageUrl === 'string' ? pic.originImageUrl.trim() : '';
    const md5HexStr = typeof pic?.md5HexStr === 'string' ? pic.md5HexStr.trim() : '';

    if (originImageUrl) {
      if (originImageUrl.startsWith('http://') || originImageUrl.startsWith('https://')) {
        urls.push(originImageUrl);
      } else {
        try {
          const parsed = new URL(LEGACY_IMAGE_ORIGIN + originImageUrl);
          const appid = parsed.searchParams.get('appid');
          if (appid && ['1406', '1407'].includes(appid)) {
            let rkey = parsed.searchParams.get('rkey');
            if (rkey) {
              urls.push(NT_IMAGE_ORIGIN + originImageUrl);
              if (originImageUrl.includes('&spec=0')) {
                urls.push(NT_IMAGE_ORIGIN + originImageUrl.replace('&spec=0', '&spec=720'));
              }
            } else {
              const rkeys = await this.rkeyManager.getRkey();
              rkey = appid === '1406' ? rkeys.private_rkey : rkeys.group_rkey;
              if (rkey) {
                urls.push(NT_IMAGE_ORIGIN + originImageUrl + rkey);
                if (originImageUrl.includes('&spec=0')) {
                  urls.push(NT_IMAGE_ORIGIN + originImageUrl.replace('&spec=0', '&spec=720') + rkey);
                }
              }
            }
          } else {
            urls.push(LEGACY_IMAGE_ORIGIN + originImageUrl);
          }
        } catch {
          urls.push(LEGACY_IMAGE_ORIGIN + originImageUrl);
        }
      }
    }

    if (md5HexStr && !originImageUrl) {
      urls.push(`${LEGACY_IMAGE_ORIGIN}/gchatpic_new/0/0-0-${md5HexStr.toUpperCase()}/0`);
      urls.push(`${LEGACY_IMAGE_ORIGIN}/gchatpic_new/0/0-0-${md5HexStr.toUpperCase()}/720`);
    }

    return [...new Set(urls)];
  }

  private async tryHttpDownload(pic: any): Promise<Buffer | null> {
    const urls = await this.buildHttpCandidateUrls(pic);
    for (const url of urls) {
      try {
        const buf = await this.httpGetBuffer(url, 0);
        if (isValidImageBuffer(buf)) return buf;
        this.log('HTTP response is not a valid image (expired or invalid rkey):', url, 'bytes=', buf.length);
      } catch (e: any) {
        this.log('HTTP download failed:', url, e?.message ?? String(e));
      }
    }
    return null;
  }

  private httpGetBuffer(url: string, redirects: number): Promise<Buffer> {
    if (redirects > 5) return Promise.reject(new Error('Too many redirects'));

    return new Promise((resolve, reject) => {
      const client = url.startsWith('https') ? https : http;
      const req = client.get(
        url,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) QQ/9.9.27 Chrome/120.0.0.0 Safari/537.36',
          },
          timeout: HTTP_TIMEOUT_MS,
        },
        res => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status <= 399 && res.headers.location) {
            res.resume();
            const nextUrl = new URL(res.headers.location, url).toString();
            resolve(this.httpGetBuffer(nextUrl, redirects + 1));
            return;
          }

          if (status !== 200) {
            res.resume();
            reject(new Error(`HTTP ${status}`));
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          const MAX_BYTES = 50 * 1024 * 1024;

          res.on('error', reject);
          res.on('data', chunk => {
            const b = Buffer.from(chunk);
            total += b.length;
            if (total > MAX_BYTES) {
              req.destroy(new Error('Image exceeds 50MB limit'));
              return;
            }
            chunks.push(b);
          });
          res.on('end', () => resolve(Buffer.concat(chunks)));
        },
      );

      req.setTimeout(HTTP_TIMEOUT_MS, () => {
        req.destroy(new Error('Request timeout'));
      });
      req.on('error', reject);
    });
  }
}
