import fs from 'node:fs';
import path from 'node:path';
import {
  RICH_MEDIA_DOWNLOAD_TYPE,
  RICH_MEDIA_THUMB_SIZE,
  triggerDownloadRichMedia,
  waitForNativeDownload,
} from './nativeMedia';
import { isValidImageFile } from './imageRecovery';

export const VIDEO_THUMB_SIZES = [0, 198, 720] as const;
const MIN_VIDEO_BYTES = 128;
const VIDEO_PRELOAD_DELAY_MS = 1800;
const MAX_VIDEO_CONCURRENT = 2;

export function hasVideoElements(msg: any): boolean {
  return Array.isArray(msg?.elements) && msg.elements.some((el: any) => Boolean(el?.videoElement));
}

export function isValidVideoFile(filePath: unknown): boolean {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > MIN_VIDEO_BYTES;
  } catch {
    return false;
  }
}

export function extractThumbPathFromRaw(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Map) {
    for (const key of VIDEO_THUMB_SIZES) {
      const v = raw.get(key) ?? raw.get(String(key));
      if (typeof v === 'string' && v) return v;
    }
    for (const v of raw.values()) {
      if (typeof v === 'string' && v) return v;
    }
    return '';
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    for (const key of VIDEO_THUMB_SIZES) {
      const v = obj[String(key)];
      if (typeof v === 'string' && v) return v;
    }
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && v) return v;
    }
  }
  return '';
}

export function buildLocalVideoThumbCandidates(video: any): string[] {
  const filePath = typeof video?.filePath === 'string' ? video.filePath : '';
  if (!filePath) return [];

  const videoDir = path.dirname(filePath);
  const thumbDirs = [
    path.join(path.dirname(videoDir), 'Thumb'),
    path.join(videoDir, 'Thumb'),
    videoDir,
  ];

  const stems = new Set<string>();
  for (const field of ['videoMd5', 'thumbMd5'] as const) {
    const val = video?.[field];
    if (typeof val === 'string' && val.trim()) {
      stems.add(val.trim());
      stems.add(val.trim().toLowerCase());
    }
  }
  const fileName = typeof video?.fileName === 'string' ? video.fileName : '';
  if (fileName) {
    const stripped = fileName.replace(/\.[a-z0-9]+$/i, '');
    if (stripped) stems.add(stripped);
  }
  const baseFromPath = path.basename(filePath, path.extname(filePath));
  if (baseFromPath) stems.add(baseFromPath);

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of thumbDirs) {
    for (const stem of stems) {
      for (const name of [
        `${stem}_0.png`,
        `${stem}.png`,
        `${stem}_0.jpg`,
        `${stem}.jpg`,
        `${stem}_720.jpg`,
        `${stem}_720.png`,
      ]) {
        const full = path.join(dir, name);
        if (!seen.has(full)) {
          seen.add(full);
          candidates.push(full);
        }
      }
    }
  }
  return candidates;
}

export function findBackupVideoThumb(
  imagesDir: string | undefined,
  msgId: string,
  idx: number,
  video: any,
  cachedDirFiles?: string[],
): string {
  if (!imagesDir) return '';
  try {
    const files = cachedDirFiles ?? (fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir) : []);
    const exactPrefix = `vthumb_${msgId}_${idx}_`;
    for (const f of files) {
      if (f.startsWith(exactPrefix)) {
        const full = path.join(imagesDir, f);
        if (isValidImageFile(full)) return full;
      }
    }
    const md5 = String(video?.thumbMd5 || video?.videoMd5 || '').toLowerCase();
    if (md5.length >= 16) {
      const needle = `_${md5.slice(0, 32)}`;
      for (const f of files) {
        if (f.startsWith('vthumb_') && f.toLowerCase().includes(needle)) {
          const full = path.join(imagesDir, f);
          if (isValidImageFile(full)) return full;
        }
      }
    }
  } catch {
    // ignore backup scan errors
  }
  return '';
}

export function resolveVideoThumbPath(
  video: any,
  opts?: { imagesDir?: string; msgId?: string; idx?: number; cachedDirFiles?: string[] },
): string {
  const fromRaw = extractThumbPathFromRaw(video?.thumbPath);
  if (fromRaw && isValidImageFile(fromRaw)) return fromRaw;

  for (const candidate of buildLocalVideoThumbCandidates(video)) {
    if (isValidImageFile(candidate)) return candidate;
  }

  if (opts?.imagesDir && opts.msgId != null) {
    const backup = findBackupVideoThumb(
      opts.imagesDir,
      opts.msgId,
      opts.idx ?? 0,
      video,
      opts.cachedDirFiles,
    );
    if (backup) return backup;
  }

  return '';
}

export function resolveVideoFilePath(video: any): string {
  const fp = typeof video?.filePath === 'string' ? video.filePath : '';
  return isValidVideoFile(fp) ? fp : '';
}

export function backupVideoThumbToDir(
  imagesDir: string,
  msgId: string,
  idx: number,
  video: any,
  thumbPath: string,
): string {
  if (!thumbPath || !isValidImageFile(thumbPath)) return thumbPath;
  try {
    fs.mkdirSync(imagesDir, { recursive: true });
    const ext = path.extname(thumbPath) || '.jpg';
    const hash = String(video?.thumbMd5 || video?.videoMd5 || 'cover')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 32);
    const dest = path.join(imagesDir, `vthumb_${msgId}_${idx}_${hash}${ext}`);
    if (!isValidImageFile(dest)) {
      fs.copyFileSync(thumbPath, dest);
    }
    return dest;
  } catch {
    return thumbPath;
  }
}

/**
 * Normalizes videoElement.thumbPath from Map -> plain object before JSON.stringify persistence,
 * preventing cover loss after restarting QQ.
 */
export function prepareRecordVideoForStorage<T extends { id: string; msg: any }>(
  record: T,
  imagesDir: string,
  saveBackup: boolean,
): T {
  const msg = record?.msg;
  if (!Array.isArray(msg?.elements) || !msg.elements.some((el: any) => Boolean(el?.videoElement))) {
    return record;
  }

  const nextElements = msg.elements.map((el: any, idx: number) => {
    const video = el?.videoElement;
    if (!video) return el;

    let thumb = resolveVideoThumbPath(video, { imagesDir, msgId: record.id, idx });
    if (thumb && saveBackup) {
      backupVideoThumbToDir(imagesDir, record.id, idx, video, thumb);
    }
    if (!thumb) {
      thumb = extractThumbPathFromRaw(video.thumbPath);
    }
    if (!thumb) return el;

    const thumbObj: Record<string, string> = {};
    for (const sz of VIDEO_THUMB_SIZES) {
      thumbObj[String(sz)] = thumb;
    }

    return {
      ...el,
      videoElement: {
        ...video,
        thumbPath: thumbObj,
      },
    };
  });

  return {
    ...record,
    msg: {
      ...msg,
      elements: nextElements,
    },
  };
}

/**
 * Restores videoElement.thumbPath back to Map<number, string> and fixes transferStatus
 * so QQNT renders recalled video covers and plays cached videos after restart.
 */
export function hydrateVideoElementsForRuntime(msg: any, imagesDir?: string): void {
  if (!Array.isArray(msg?.elements)) return;
  const msgId = String(msg?.msgId ?? '');

  for (let idx = 0; idx < msg.elements.length; idx++) {
    const video = msg.elements[idx]?.videoElement;
    if (!video) continue;

    const thumb = resolveVideoThumbPath(video, { imagesDir, msgId, idx });
    if (thumb) {
      video.thumbPath = new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, thumb]));
    } else if (!(video.thumbPath instanceof Map)) {
      const fallback = extractThumbPathFromRaw(video.thumbPath);
      video.thumbPath = fallback
        ? new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, fallback]))
        : new Map<number, string>();
    }

    if (resolveVideoFilePath(video)) {
      video.transferStatus = 2;
      video.invalidState = 0;
    }
  }
}

export function mergeVideoFields(prevMsg: any, nextMsg: any): any {
  if (!Array.isArray(prevMsg?.elements) || !Array.isArray(nextMsg?.elements)) return nextMsg;

  for (let i = 0; i < nextMsg.elements.length; i++) {
    const nextVideo = nextMsg.elements[i]?.videoElement;
    if (!nextVideo) continue;

    const prevEl =
      prevMsg.elements.find((e: any) => e?.elementId && e.elementId === nextMsg.elements[i]?.elementId) ??
      prevMsg.elements[i];
    const prevVideo = prevEl?.videoElement;
    if (!prevVideo) continue;

    if (!nextVideo.filePath && prevVideo.filePath) nextVideo.filePath = prevVideo.filePath;
    if (!nextVideo.videoMd5 && prevVideo.videoMd5) nextVideo.videoMd5 = prevVideo.videoMd5;
    if (!nextVideo.thumbMd5 && prevVideo.thumbMd5) nextVideo.thumbMd5 = prevVideo.thumbMd5;
    if (!nextVideo.fileName && prevVideo.fileName) nextVideo.fileName = prevVideo.fileName;
    if (!nextVideo.fileSize && prevVideo.fileSize) nextVideo.fileSize = prevVideo.fileSize;

    const nextThumb = extractThumbPathFromRaw(nextVideo.thumbPath);
    const prevThumb = extractThumbPathFromRaw(prevVideo.thumbPath);
    if (!nextThumb && prevThumb) {
      nextVideo.thumbPath =
        prevVideo.thumbPath instanceof Map
          ? new Map(prevVideo.thumbPath)
          : new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, prevThumb]));
    }
  }

  return nextMsg;
}

interface VideoPreloadTask {
  msgRecord: any;
  el: any;
  filePath: string;
  fileSize: number;
  preferredPeerId?: number;
}

export class VideoRecoveryManager {
  private imagesDir: string;
  private preDownloadVideos = true;
  private maxSizeBytes = 50 * 1024 * 1024;
  private saveImagesToDataDir = false;
  private queue: VideoPreloadTask[] = [];
  private activeCount = 0;
  private queuedKeys = new Set<string>();
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private log: (...args: unknown[]) => void;

  constructor(dataDir: string, log: (...args: unknown[]) => void) {
    this.imagesDir = path.join(dataDir, 'images');
    this.log = log;
  }

  configure(opts: {
    preDownloadVideos: boolean;
    videoPreDownloadMaxSizeMB: number;
    saveImagesToDataDir: boolean;
  }): void {
    this.preDownloadVideos = Boolean(opts.preDownloadVideos);
    const mb = Number(opts.videoPreDownloadMaxSizeMB);
    this.maxSizeBytes = Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 0;
    this.saveImagesToDataDir = Boolean(opts.saveImagesToDataDir);
  }

  enqueuePreDownload(msgRecord: any, preferredPeerId?: number): void {
    if (!this.preDownloadVideos || !Array.isArray(msgRecord?.elements)) return;
    const msgId = String(msgRecord?.msgId ?? '');
    if (!msgId) return;

    for (const el of msgRecord.elements) {
      const video = el?.videoElement;
      if (!video || !el?.elementId) continue;

      const key = `${msgId}:${String(el.elementId)}`;
      if (this.queuedKeys.has(key)) continue;

      const filePath = typeof video.filePath === 'string' ? video.filePath : '';
      if (!filePath) continue;
      if (isValidVideoFile(filePath)) continue;

      const fileSize = Number(video.fileSize ?? 0);
      if (this.maxSizeBytes > 0 && Number.isFinite(fileSize) && fileSize > this.maxSizeBytes) {
        this.log(`[VideoPreload] Skip over size limit: msgId=${msgId}, size=${fileSize}B > ${this.maxSizeBytes}B`);
        this.rememberKey(key);
        continue;
      }

      this.rememberKey(key);
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        if (!this.preDownloadVideos) return;
        if (isValidVideoFile(filePath)) return;
        if (this.queue.length >= 30) this.queue.shift();
        this.queue.push({ msgRecord, el, filePath, fileSize, preferredPeerId });
        this.pumpQueue();
      }, VIDEO_PRELOAD_DELAY_MS);
      this.pendingTimers.add(timer);
    }
  }

  recoverRecalledVideos(msgRecord: any, preferredPeerId?: number): void {
    if (!Array.isArray(msgRecord?.elements)) return;
    const msgId = String(msgRecord?.msgId ?? '');

    hydrateVideoElementsForRuntime(msgRecord, this.imagesDir);

    for (let idx = 0; idx < msgRecord.elements.length; idx++) {
      const el = msgRecord.elements[idx];
      const video = el?.videoElement;
      if (!video) continue;

      if (this.saveImagesToDataDir) {
        const thumb = resolveVideoThumbPath(video, { imagesDir: this.imagesDir, msgId, idx });
        if (thumb) {
          backupVideoThumbToDir(this.imagesDir, msgId, idx, video, thumb);
        }
      }

      // If video wasn't cached yet, attempt one best-effort native download while server token may still exist
      const filePath = typeof video.filePath === 'string' ? video.filePath : '';
      const fileSize = Number(video.fileSize ?? 0);
      const withinLimit = this.maxSizeBytes === 0 || !Number.isFinite(fileSize) || fileSize <= this.maxSizeBytes;
      if (filePath && !isValidVideoFile(filePath) && withinLimit && el?.elementId) {
        triggerDownloadRichMedia(
          msgRecord,
          el,
          RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL,
          RICH_MEDIA_THUMB_SIZE.DEFAULT,
          preferredPeerId,
          0,
        );
      }
    }
  }

  private rememberKey(key: string): void {
    this.queuedKeys.add(key);
    if (this.queuedKeys.size > 1000) {
      const first = this.queuedKeys.values().next().value;
      if (first) this.queuedKeys.delete(first);
    }
  }

  private pumpQueue(): void {
    while (this.activeCount < MAX_VIDEO_CONCURRENT && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) break;
      if (isValidVideoFile(task.filePath)) continue;

      this.activeCount++;
      const started = triggerDownloadRichMedia(
        task.msgRecord,
        task.el,
        RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL,
        RICH_MEDIA_THUMB_SIZE.DEFAULT,
        task.preferredPeerId,
        0,
      );

      if (!started) {
        this.activeCount--;
        continue;
      }

      this.log(`[VideoPreload] Dispatched msgId=${task.msgRecord.msgId} size=${task.fileSize}B`);
      void waitForNativeDownload({
        msgId: String(task.msgRecord.msgId),
        elementId: String(task.el.elementId),
        watchPaths: [task.filePath],
        isValidFile: isValidVideoFile,
        timeoutMs: 20_000,
      })
        .then(res => {
          if (res.ok) {
            this.log(`[VideoPreload] Completed msgId=${task.msgRecord.msgId} -> ${res.filePath}`);
          }
        })
        .catch(() => {})
        .finally(() => {
          this.activeCount--;
          this.pumpQueue();
        });
    }
  }
}
