import fs from 'node:fs';
import path from 'node:path';
import { isValidImageFile } from './imageRecovery';
import { resolveVideoFilePath, resolveVideoThumbPath } from './videoRecovery';

export type ViewerMediaFilter = 'all' | 'image' | 'video' | 'file';

export type ViewerMsgPart =
  | { type: 'text'; text: string }
  | { type: 'at'; text: string }
  | { type: 'face'; faceId: number; text: string }
  | { type: 'reply'; senderName: string; text: string }
  | {
      type: 'image';
      path: string;
      exists: boolean;
      fileName: string;
      width: number;
      height: number;
    }
  | {
      type: 'video';
      path: string;
      exists: boolean;
      thumbPath: string;
      thumbExists: boolean;
      fileName: string;
      fileSize: number;
      duration: number;
    }
  | {
      type: 'file';
      path: string;
      exists: boolean;
      fileName: string;
      fileSize: number;
    }
  | { type: 'ptt'; duration: number; text: string }
  | { type: 'forward'; title: string; previews: string[] }
  | { type: 'ark'; title: string; desc: string; url: string }
  | { type: 'unknown'; label: string };

export interface ViewerRecalledItem {
  id: string;
  peerUid: string;
  peerName: string;
  chatType: number;
  senderUid: string;
  senderUin: string;
  senderName: string;
  msgTime: number;
  summaryText: string;
  parts: ViewerMsgPart[];
  hasImage: boolean;
  hasVideo: boolean;
  hasFile: boolean;
}

export interface ViewerSessionSummary {
  peerUid: string;
  peerName: string;
  chatType: number;
  count: number;
  latestTime: number;
}

export interface ViewerPageRequest {
  cursor?: string;
  limit?: number;
  peerUid?: string;
  keyword?: string;
  mediaFilter?: ViewerMediaFilter;
}

export interface ViewerPageResponse {
  items: ViewerRecalledItem[];
  sessions: ViewerSessionSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  scannedCount: number;
  storageMode: 'level' | 'json' | 'memory';
  saveDbEnabled: boolean;
}

interface StoredRecordLike {
  id: string;
  sender?: string;
  msg: any;
}

const IMAGE_EXTS = ['.jpg', '.png', '.gif', '.webp', '.jpeg', '.bmp'];

let cachedImagesDirFiles: string[] = [];
let cachedImagesDirAt = 0;

function getImagesDirFilesCached(imagesDir: string): string[] {
  const now = Date.now();
  if (now - cachedImagesDirAt < 5000 && cachedImagesDirFiles.length > 0) {
    return cachedImagesDirFiles;
  }
  try {
    cachedImagesDirFiles = fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir) : [];
  } catch {
    cachedImagesDirFiles = [];
  }
  cachedImagesDirAt = now;
  return cachedImagesDirFiles;
}

function resolvePicPathForViewer(
  pic: any,
  msgId: string,
  idx: number,
  imagesDir: string,
  backupFiles: string[],
): string {
  const sp = typeof pic?.sourcePath === 'string' ? pic.sourcePath : '';
  if (isValidImageFile(sp)) return sp;

  // Check backup dir first (fast in-memory filename match)
  const exactPrefix = `${msgId}_${idx}_`;
  for (const f of backupFiles) {
    if (f.startsWith(exactPrefix)) {
      const full = path.join(imagesDir, f);
      if (isValidImageFile(full)) return full;
    }
  }
  const md5 = typeof pic?.md5HexStr === 'string' ? pic.md5HexStr.toLowerCase() : '';
  if (md5.length >= 16) {
    const needle = `_${md5.slice(0, 32)}`;
    for (const f of backupFiles) {
      if (!f.startsWith('vthumb_') && f.toLowerCase().includes(needle)) {
        const full = path.join(imagesDir, f);
        if (isValidImageFile(full)) return full;
      }
    }
  }

  // Check thumbPath map/object
  if (pic?.thumbPath instanceof Map) {
    for (const k of [0, 720, 198]) {
      const v = pic.thumbPath.get(k);
      if (typeof v === 'string' && isValidImageFile(v)) return v;
    }
    for (const v of pic.thumbPath.values()) {
      if (typeof v === 'string' && isValidImageFile(v)) return v;
    }
  } else if (pic?.thumbPath && typeof pic.thumbPath === 'object') {
    for (const k of ['0', '720', '198']) {
      const v = pic.thumbPath[k];
      if (typeof v === 'string' && isValidImageFile(v)) return v;
    }
    for (const v of Object.values(pic.thumbPath)) {
      if (typeof v === 'string' && isValidImageFile(v)) return v;
    }
  }

  // Check QQNT Thumb dir beside Ori
  if (sp) {
    const dir = path.dirname(sp);
    const ext = path.extname(sp) || '.jpg';
    const parentDir = path.dirname(dir);
    const thumbDir = /[\\/]ori$/i.test(dir) ? path.join(parentDir, 'Thumb') : path.join(dir, '..', 'Thumb');
    const stems = [md5, path.basename(sp, ext)].filter(Boolean);
    for (const stem of stems) {
      for (const suffix of ['_0', '_720', '_198']) {
        for (const tryExt of [ext, ...IMAGE_EXTS]) {
          const cand = path.join(thumbDir, `${stem}${suffix}${tryExt}`);
          if (isValidImageFile(cand)) return cand;
        }
      }
    }
  }

  return sp;
}

function parseForwardXml(xml: string): { title: string; previews: string[] } {
  const titleMatch = xml.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = titleMatch?.[1]?.trim() || '聊天记录';
  const previews: string[] = [];
  const regex = /<title[^>]*>([^<]+)<\/title>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = regex.exec(xml)) !== null) {
    const text = match[1]?.trim();
    if (text && idx > 0) previews.push(text);
    idx++;
    if (previews.length >= 4) break;
  }
  return { title, previews };
}

function parseArkJson(raw: string): { title: string; desc: string; url: string } {
  try {
    const obj = JSON.parse(raw);
    const prompt = typeof obj?.prompt === 'string' ? obj.prompt : '';
    const detail = obj?.meta?.detail_1 ?? obj?.meta?.news ?? obj?.meta?.contact ?? obj?.meta?.music ?? null;
    const title = String(detail?.title || detail?.tag || prompt || '卡片消息');
    const desc = String(detail?.desc || detail?.preview || '');
    const url = String(detail?.qqdocurl || detail?.jumpUrl || detail?.url || '');
    return { title, desc, url };
  } catch {
    return { title: '卡片消息', desc: '', url: '' };
  }
}

export function serializeRecordForViewer(record: StoredRecordLike, imagesDir: string): ViewerRecalledItem | null {
  const msg = record?.msg;
  if (!msg || typeof msg !== 'object') return null;

  const backupFiles = getImagesDirFilesCached(imagesDir);
  const id = String(record.id ?? msg.msgId ?? '');
  if (!id) return null;

  const chatType = Number(msg.chatType ?? 2);
  const peerUid = String(msg.peerUid ?? record.sender ?? '');
  const peerName =
    String(msg.peerName ?? '').trim() ||
    (chatType === 2 ? `群聊 ${peerUid}` : chatType === 1 ? `好友 ${peerUid}` : peerUid || '未知会话');

  const senderUid = String(msg.senderUid ?? '');
  const senderUin = String(msg.senderUin ?? '');
  const senderName =
    String(msg.sendMemberName || msg.sendNickName || msg.sendRemarkName || senderUin || senderUid || '未知发送者').trim();

  let rawTime = Number(msg.msgTime ?? 0);
  if (rawTime > 0 && rawTime < 1e12) rawTime *= 1000;

  const parts: ViewerMsgPart[] = [];
  const summaryChunks: string[] = [];
  let hasImage = false;
  let hasVideo = false;
  let hasFile = false;

  const elements: any[] = Array.isArray(msg.elements) ? msg.elements : [];
  for (let idx = 0; idx < elements.length; idx++) {
    const el = elements[idx];
    if (!el || typeof el !== 'object') continue;

    if (el.replyElement) {
      const r = el.replyElement;
      const rSender = String(r.senderUidStr || r.senderUid || '').trim();
      const rText = Array.isArray(r.sourceMsgTextElems)
        ? r.sourceMsgTextElems.map((x: any) => x?.textElemContent || '').join('')
        : '';
      parts.push({ type: 'reply', senderName: rSender, text: rText || '引用消息' });
      if (rText) summaryChunks.push(rText);
      continue;
    }

    if (el.textElement) {
      const content = String(el.textElement.content ?? '');
      if (!content) continue;
      if (Number(el.textElement.atType ?? 0) > 0) {
        parts.push({ type: 'at', text: content });
      } else {
        parts.push({ type: 'text', text: content });
      }
      summaryChunks.push(content);
      continue;
    }

    if (el.faceElement) {
      const faceId = Number(el.faceElement.faceIndex ?? 0);
      const faceText = String(el.faceElement.faceText || `[表情:${faceId}]`);
      parts.push({ type: 'face', faceId, text: faceText });
      summaryChunks.push(faceText);
      continue;
    }

    if (el.marketFaceElement) {
      const name = String(el.marketFaceElement.faceName || '[商城表情]');
      parts.push({ type: 'face', faceId: -1, text: name });
      summaryChunks.push(name);
      continue;
    }

    if (el.picElement) {
      hasImage = true;
      const pic = el.picElement;
      const resolved = resolvePicPathForViewer(pic, id, idx, imagesDir, backupFiles);
      const exists = Boolean(resolved && isValidImageFile(resolved));
      parts.push({
        type: 'image',
        path: resolved,
        exists,
        fileName: String(pic.fileName || '图片'),
        width: Number(pic.picWidth ?? 0),
        height: Number(pic.picHeight ?? 0),
      });
      summaryChunks.push(String(pic.summary || '[图片]'));
      continue;
    }

    if (el.videoElement) {
      hasVideo = true;
      const video = el.videoElement;
      const videoPath = resolveVideoFilePath(video) || String(video.filePath ?? '');
      const exists = Boolean(videoPath && fs.existsSync(videoPath) && resolveVideoFilePath(video));
      const thumbPath = resolveVideoThumbPath(video, {
        imagesDir,
        msgId: id,
        idx,
        cachedDirFiles: backupFiles,
      });
      const thumbExists = Boolean(thumbPath && isValidImageFile(thumbPath));
      parts.push({
        type: 'video',
        path: videoPath,
        exists,
        thumbPath,
        thumbExists,
        fileName: String(video.fileName || '视频.mp4'),
        fileSize: Number(video.fileSize ?? 0),
        duration: Number(video.fileTime ?? 0),
      });
      summaryChunks.push(`[视频] ${video.fileName || ''}`.trim());
      continue;
    }

    if (el.fileElement) {
      hasFile = true;
      const f = el.fileElement;
      const fp = String(f.filePath ?? '');
      let exists = false;
      try {
        exists = Boolean(fp && fs.existsSync(fp) && fs.statSync(fp).isFile());
      } catch {
        exists = false;
      }
      parts.push({
        type: 'file',
        path: fp,
        exists,
        fileName: String(f.fileName || '未命名文件'),
        fileSize: Number(f.fileSize ?? 0),
      });
      summaryChunks.push(`[文件] ${f.fileName || ''}`.trim());
      continue;
    }

    if (el.pttElement) {
      const dur = Number(el.pttElement.duration ?? 0);
      const text = String(el.pttElement.text ?? '');
      parts.push({ type: 'ptt', duration: dur, text });
      summaryChunks.push(`[语音 ${dur}s] ${text}`.trim());
      continue;
    }

    if (el.multiForwardMsgElement) {
      const xml = String(el.multiForwardMsgElement.xmlContent ?? '');
      const parsed = parseForwardXml(xml);
      parts.push({ type: 'forward', title: parsed.title, previews: parsed.previews });
      summaryChunks.push(`[转发] ${parsed.title} ${parsed.previews.join(' ')}`.trim());
      continue;
    }

    if (el.arkElement) {
      const parsed = parseArkJson(String(el.arkElement.bytesData ?? ''));
      parts.push({ type: 'ark', ...parsed });
      summaryChunks.push(`[卡片] ${parsed.title} ${parsed.desc}`.trim());
      continue;
    }

    if (el.markdownElement) {
      const md = String(el.markdownElement.content ?? '');
      if (md) {
        parts.push({ type: 'text', text: md });
        summaryChunks.push(md);
      }
      continue;
    }

    if (el.walletElement) {
      const title = String(el.walletElement.receiver?.title || '红包');
      parts.push({ type: 'unknown', label: `[红包] ${title}` });
      summaryChunks.push(`[红包] ${title}`);
      continue;
    }
  }

  if (parts.length === 0) {
    parts.push({ type: 'unknown', label: '[其他类型消息]' });
  }

  return {
    id,
    peerUid,
    peerName,
    chatType,
    senderUid,
    senderUin,
    senderName,
    msgTime: rawTime,
    summaryText: summaryChunks.join(' ').trim(),
    parts,
    hasImage,
    hasVideo,
    hasFile,
  };
}

function matchesFilter(item: ViewerRecalledItem, req: ViewerPageRequest): boolean {
  if (req.peerUid && item.peerUid !== req.peerUid) return false;
  if (req.mediaFilter === 'image' && !item.hasImage) return false;
  if (req.mediaFilter === 'video' && !item.hasVideo) return false;
  if (req.mediaFilter === 'file' && !item.hasFile) return false;

  const kw = (req.keyword ?? '').trim().toLowerCase();
  if (kw) {
    const haystack = `${item.senderName} ${item.senderUin} ${item.peerName} ${item.peerUid} ${item.summaryText}`.toLowerCase();
    if (!haystack.includes(kw)) return false;
  }
  return true;
}

function trackSession(map: Map<string, ViewerSessionSummary>, item: ViewerRecalledItem): void {
  if (!item.peerUid) return;
  const prev = map.get(item.peerUid);
  if (!prev) {
    map.set(item.peerUid, {
      peerUid: item.peerUid,
      peerName: item.peerName,
      chatType: item.chatType,
      count: 1,
      latestTime: item.msgTime,
    });
  } else {
    prev.count++;
    if (item.msgTime > prev.latestTime) {
      prev.latestTime = item.msgTime;
      if (item.peerName && !item.peerName.startsWith('群聊 ') && !item.peerName.startsWith('好友 ')) {
        prev.peerName = item.peerName;
      }
    }
  }
}

function compareMsgIdDesc(a: string, b: string): number {
  if (a.length !== b.length) return b.length - a.length;
  return b.localeCompare(a);
}

export async function queryRecalledPage(opts: {
  req: ViewerPageRequest;
  recalledCache: StoredRecordLike[];
  saveDb: boolean;
  effectiveStorage: 'level' | 'json';
  levelDb: any;
  jsonDb: Record<string, unknown> | null;
  imagesDir: string;
}): Promise<ViewerPageResponse> {
  const { req, recalledCache, saveDb, effectiveStorage, levelDb, jsonDb, imagesDir } = opts;
  const limit = Math.min(Math.max(Number(req.limit ?? 40), 1), 100);
  const hasActiveFilter = Boolean(
    req.peerUid || (req.keyword && req.keyword.trim()) || (req.mediaFilter && req.mediaFilter !== 'all'),
  );
  // Bounded per-request DB scan budget so even a multi-GB LevelDB never freezes main process
  const maxScanBudget = hasActiveFilter ? 1500 : limit * 3;

  const items: ViewerRecalledItem[] = [];
  const sessionMap = new Map<string, ViewerSessionSummary>();
  const seenIds = new Set<string>();
  let scannedCount = 0;
  let lastDbKey: string | null = null;
  let hasMore = false;

  // 1. On first page (no cursor), include newest in-memory recalled records first
  if (!req.cursor) {
    const sortedMem = [...recalledCache].sort((a, b) => compareMsgIdDesc(String(a.id), String(b.id)));
    for (const rec of sortedMem) {
      const id = String(rec.id);
      if (seenIds.has(id)) continue;
      const serialized = serializeRecordForViewer(rec, imagesDir);
      if (!serialized) continue;
      seenIds.add(id);
      trackSession(sessionMap, serialized);
      if (matchesFilter(serialized, req)) {
        items.push(serialized);
      }
    }
  }

  // 2. Stream from persistent storage (LevelDB reverse cursor OR reverse-sorted JSON keys)
  let storageMode: 'level' | 'json' | 'memory' = 'memory';

  if (saveDb && effectiveStorage === 'level' && levelDb) {
    storageMode = 'level';
    const iterOpts: Record<string, unknown> = {
      reverse: true,
      keys: true,
      values: true,
    };
    if (req.cursor) {
      iterOpts.lt = req.cursor;
    }

    const iter = levelDb.iterator(iterOpts);
    try {
      for await (const [rawKey, rawVal] of iter) {
        const key = String(rawKey);
        if (items.length >= limit || scannedCount >= maxScanBudget) {
          hasMore = true;
          break;
        }
        lastDbKey = key;
        scannedCount++;

        if (seenIds.has(key)) continue;
        let parsed: StoredRecordLike | null = null;
        try {
          parsed = JSON.parse(String(rawVal)) as StoredRecordLike;
        } catch {
          continue;
        }
        if (!parsed?.msg) continue;

        const serialized = serializeRecordForViewer(parsed, imagesDir);
        if (!serialized) continue;

        seenIds.add(key);
        trackSession(sessionMap, serialized);
        if (matchesFilter(serialized, req)) {
          items.push(serialized);
        }
      }
    } finally {
      try {
        await iter.close?.();
      } catch {
        // ignore iterator close error
      }
    }
  } else if (saveDb && jsonDb) {
    storageMode = 'json';
    const allKeys = Object.keys(jsonDb).sort(compareMsgIdDesc);
    for (const key of allKeys) {
      if (req.cursor && compareMsgIdDesc(key, req.cursor) <= 0) continue;
      if (items.length >= limit || scannedCount >= maxScanBudget) {
        hasMore = true;
        break;
      }
      lastDbKey = key;
      scannedCount++;

      if (seenIds.has(key)) continue;
      const rec = jsonDb[key] as StoredRecordLike | undefined;
      if (!rec?.msg) continue;

      const serialized = serializeRecordForViewer(rec, imagesDir);
      if (!serialized) continue;

      seenIds.add(key);
      trackSession(sessionMap, serialized);
      if (matchesFilter(serialized, req)) {
        items.push(serialized);
      }
    }
  }

  // Sort final combined page newest-first (msgTime desc, fallback msgId desc)
  items.sort((a, b) => {
    if (b.msgTime !== a.msgTime) return b.msgTime - a.msgTime;
    return compareMsgIdDesc(a.id, b.id);
  });

  const sessions = [...sessionMap.values()].sort((a, b) => b.latestTime - a.latestTime);

  return {
    items,
    sessions,
    nextCursor: hasMore ? lastDbKey : null,
    hasMore,
    scannedCount,
    storageMode,
    saveDbEnabled: saveDb,
  };
}
