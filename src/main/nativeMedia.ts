import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ipcMain, webContents } from 'electron';

export const RICH_MEDIA_DOWNLOAD_TYPE = {
  ORIGINAL: 1,
  THUMB: 2,
} as const;

export const RICH_MEDIA_THUMB_SIZE = {
  DEFAULT: 0,
  SMALL: 198,
  LARGE: 720,
} as const;

export interface RichMediaCompleteInfo {
  msgId: string;
  msgElementId: string;
  filePath: string;
  fileErrCode: number;
  fileErrMsg: string;
  fileDownType: number;
  thumbSize: number;
  totalSize: string;
}

interface DownloadWaiter {
  msgId: string;
  elementId: string;
  resolve: (info: RichMediaCompleteInfo) => void;
}

const SESSION_ID = 'nt_1';
const RETRY_INTERVAL_MS = 1000;

let cachedSession: any = null;
let lastAttemptAt = 0;
let lastSessionError = '';
let nativeLogFn: ((...args: unknown[]) => void) | null = null;

const activeWaiters = new Set<DownloadWaiter>();

export function setNativeMediaLogger(fn: (...args: unknown[]) => void): void {
  nativeLogFn = fn;
}

function log(...args: unknown[]): void {
  if (nativeLogFn) nativeLogFn('[NativeMedia]', ...args);
  else console.log('\x1B[32m%s\x1B[0m', 'Anti-Recall [NativeMedia]:', ...args);
}

function getNodeRequire(): NodeRequire | null {
  try {
    if (typeof require === 'function') return require;
  } catch {
    // fallback
  }
  try {
    if (typeof __filename === 'string') return createRequire(__filename);
  } catch {
    // fallback
  }
  try {
    return createRequire(path.join(process.cwd(), 'package.json'));
  } catch {
    return null;
  }
}

function extractWrapper(mod: unknown): any {
  if (!mod || typeof mod !== 'object') return null;
  const obj = mod as Record<string, any>;
  if (typeof obj.NodeIQQNTWrapperSession?.getNTWrapperSession === 'function') return obj;
  if (typeof obj.default?.NodeIQQNTWrapperSession?.getNTWrapperSession === 'function') return obj.default;
  return null;
}

function findWrapperInCache(req: NodeRequire): any {
  try {
    const cache = req.cache;
    if (!cache) return null;
    for (const entry of Object.values(cache)) {
      const w = extractWrapper(entry?.exports);
      if (w) return w;
    }
  } catch {
    // ignore
  }
  return null;
}

function loadWrapperFromDisk(req: NodeRequire): any {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app', 'wrapper.node'));
  }
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const w = extractWrapper(req(p));
      if (w) return w;
    } catch {
      // ignore
    }
  }
  return null;
}

export function getNTWrapperSession(): any {
  if (cachedSession) return cachedSession;

  const now = Date.now();
  if (now - lastAttemptAt < RETRY_INTERVAL_MS) return null;
  lastAttemptAt = now;

  try {
    const req = getNodeRequire();
    if (!req) return null;

    const wrapper = findWrapperInCache(req) ?? loadWrapperFromDisk(req);
    if (!wrapper) throw new Error('wrapper.node not loaded');

    const session = wrapper.NodeIQQNTWrapperSession.getNTWrapperSession(SESSION_ID);
    if (!session || (typeof session.getRichMediaService !== 'function' && typeof session.getMsgService !== 'function')) {
      throw new Error(`NTWrapperSession(${SESSION_ID}) not ready`);
    }

    cachedSession = session;
    lastSessionError = '';
    log('Connected to native NTWrapperSession:', SESSION_ID);
    return cachedSession;
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    if (msg !== lastSessionError) {
      lastSessionError = msg;
      log('Native NTWrapperSession not ready:', msg);
    }
    return null;
  }
}

export function resetNTWrapperSession(): void {
  cachedSession = null;
  lastAttemptAt = 0;
}

export function notifyRichMediaDownloadComplete(notifyInfo: any): void {
  if (!notifyInfo || typeof notifyInfo !== 'object') return;
  const info: RichMediaCompleteInfo = {
    msgId: String(notifyInfo.msgId ?? ''),
    msgElementId: String(notifyInfo.msgElementId ?? ''),
    filePath: String(notifyInfo.filePath ?? ''),
    fileErrCode: Number(notifyInfo.fileErrCode ?? 0),
    fileErrMsg: String(notifyInfo.fileErrMsg ?? ''),
    fileDownType: Number(notifyInfo.fileDownType ?? 0),
    thumbSize: Number(notifyInfo.thumbSize ?? 0),
    totalSize: String(notifyInfo.totalSize ?? '0'),
  };

  for (const waiter of activeWaiters) {
    if (waiter.msgId !== info.msgId) continue;
    if (waiter.elementId && info.msgElementId && waiter.elementId !== info.msgElementId) continue;
    activeWaiters.delete(waiter);
    waiter.resolve(info);
  }
}

function normalizeThumbPathMap(raw: unknown): Map<number, string> {
  const map = new Map<number, string>();
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      const nk = Number(k);
      if (Number.isFinite(nk) && typeof v === 'string' && v) map.set(nk, v);
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const nk = Number(k);
      if (Number.isFinite(nk) && typeof v === 'string' && v) map.set(nk, v);
    }
  }
  return map;
}

/**
 * Builds a clean MsgElement clone suitable for wrapper.node N-API conversion.
 * Specifically fixes JSON-serialized fields (thumbPath: {} -> Map, extBufForUI: {} -> undefined).
 */
export function sanitizePicElemForNative(el: any): Record<string, any> | null {
  const pic = el?.picElement;
  if (!pic || typeof pic !== 'object') return null;

  const cleanPic: Record<string, any> = {
    picSubType: Number(pic.picSubType ?? 0),
    picSubSubType: pic.picSubSubType ?? null,
    fileName: String(pic.fileName ?? ''),
    fileSize: String(pic.fileSize ?? '0'),
    picWidth: Number(pic.picWidth ?? 0),
    picHeight: Number(pic.picHeight ?? 0),
    original: Boolean(pic.original),
    md5HexStr: String(pic.md5HexStr ?? ''),
    sourcePath: String(pic.sourcePath ?? ''),
    thumbPath: normalizeThumbPathMap(pic.thumbPath),
    transferStatus: Number(pic.transferStatus ?? 0),
    progress: Number(pic.progress ?? 0),
    picType: Number(pic.picType ?? 1000),
    invalidState: Number(pic.invalidState ?? 0),
    fileUuid: String(pic.fileUuid ?? ''),
    fileSubId: String(pic.fileSubId ?? ''),
    thumbFileSize: Number(pic.thumbFileSize ?? 0),
    fileBizId: pic.fileBizId ?? null,
    downloadIndex: pic.downloadIndex ?? null,
    summary: String(pic.summary ?? ''),
    emojiFrom: pic.emojiFrom ?? null,
    emojiWebUrl: pic.emojiWebUrl ?? null,
    emojiAd:
      pic.emojiAd && typeof pic.emojiAd === 'object'
        ? { url: String(pic.emojiAd.url ?? ''), desc: String(pic.emojiAd.desc ?? '') }
        : { url: '', desc: '' },
    emojiMall:
      pic.emojiMall && typeof pic.emojiMall === 'object'
        ? { packageId: Number(pic.emojiMall.packageId ?? 0), emojiId: Number(pic.emojiMall.emojiId ?? 0) }
        : { packageId: 0, emojiId: 0 },
    emojiZplan:
      pic.emojiZplan && typeof pic.emojiZplan === 'object'
        ? {
            actionId: Number(pic.emojiZplan.actionId ?? 0),
            actionName: String(pic.emojiZplan.actionName ?? ''),
            actionType: Number(pic.emojiZplan.actionType ?? 0),
            playerNumber: Number(pic.emojiZplan.playerNumber ?? 0),
            peerUid: String(pic.emojiZplan.peerUid ?? '0'),
            bytesReserveInfo: String(pic.emojiZplan.bytesReserveInfo ?? ''),
          }
        : {
            actionId: 0,
            actionName: '',
            actionType: 0,
            playerNumber: 0,
            peerUid: '0',
            bytesReserveInfo: '',
          },
    originImageMd5: String(pic.originImageMd5 ?? ''),
    originImageUrl: String(pic.originImageUrl ?? ''),
    import_rich_media_context: pic.import_rich_media_context ?? null,
    isFlashPic: pic.isFlashPic ?? null,
    storeID: Number(pic.storeID ?? 1),
  };

  return {
    elementType: Number(el.elementType ?? 2),
    elementId: String(el.elementId ?? '0'),
    elementGroupId: Number(el.elementGroupId ?? 0),
    extBufForUI: undefined,
    textElement: null,
    faceElement: null,
    marketFaceElement: null,
    replyElement: null,
    picElement: cleanPic,
    pttElement: null,
    videoElement: null,
    grayTipElement: null,
    arkElement: null,
    fileElement: null,
    liveGiftElement: null,
    markdownElement: null,
    structLongMsgElement: null,
    multiForwardMsgElement: null,
    giphyElement: null,
    walletElement: null,
    inlineKeyboardElement: null,
    textGiftElement: null,
    calendarElement: null,
    yoloGameResultElement: null,
    avRecordElement: null,
    structMsgElement: null,
    faceBubbleElement: null,
    shareLocationElement: null,
    tofuRecordElement: null,
    taskTopMsgElement: null,
    recommendedMsgElement: null,
    actionBarElement: null,
    prologueMsgElement: null,
    forwardMsgElement: null,
  };
}

function dispatchNtApiIpcFallback(cmdName: string, payloadArg: Record<string, unknown>, preferredPeerId?: number): boolean {
  try {
    const allWc = webContents.getAllWebContents();
    const candidates = preferredPeerId
      ? [webContents.fromId(preferredPeerId), ...allWc].filter(Boolean)
      : allWc;

    for (const wc of candidates) {
      if (!wc || wc.isDestroyed()) continue;
      const peerId = wc.id;
      const ch = `RM_IPCFROM_RENDERER${peerId}`;
      const listeners = ipcMain.listeners(ch);
      if (!listeners.length) continue;

      const event = {
        sender: wc,
        reply: (...args: unknown[]) => {
          if (!wc.isDestroyed()) wc.send(ch, ...args);
        },
      };
      const meta = {
        type: 'request',
        callbackId: crypto.randomUUID(),
        eventName: 'ntApi',
        peerId,
      };
      const body = {
        cmdName,
        cmdType: 'invoke',
        payload: [payloadArg, null],
      };

      for (const listener of listeners) {
        try {
          (listener as any)(event, meta, body);
        } catch {
          // ignore individual listener errors
        }
      }
      return true;
    }
  } catch (e) {
    log('IPC fallback failed for', cmdName, e);
  }
  return false;
}

export function triggerDownloadRichMediaInVisit(
  msgRecord: any,
  el: any,
  downloadType: number,
  thumbSize: number,
  preferredPeerId?: number,
): boolean {
  const cleanElem = sanitizePicElemForNative(el);
  if (!cleanElem) return false;

  const downReq = {
    downloadType,
    thumbSize,
    msgId: String(msgRecord?.msgId ?? '0'),
    msgRandom: String(msgRecord?.msgRandom ?? '0'),
    msgSeq: String(msgRecord?.msgSeq ?? '0'),
    msgTime: String(msgRecord?.msgTime ?? '0'),
    chatType: Number(msgRecord?.chatType ?? 2),
    senderUid: String(msgRecord?.senderUid ?? ''),
    peerUid: String(msgRecord?.peerUid ?? ''),
    guildId: String(msgRecord?.guildId ?? ''),
    elem: cleanElem,
    useHttps: 1,
    triggerType: 1,
  };

  const session = getNTWrapperSession();
  if (session && typeof session.getRichMediaService === 'function') {
    try {
      const rm = session.getRichMediaService();
      if (rm && typeof rm.downloadRichMediaInVisit === 'function') {
        rm.downloadRichMediaInVisit(downReq);
        return true;
      }
    } catch (e: any) {
      log('Native downloadRichMediaInVisit error:', e?.message ?? e);
      if (String(e?.message ?? '').includes('not valid') || String(e?.message ?? '').includes('session')) {
        resetNTWrapperSession();
      }
    }
  }

  return dispatchNtApiIpcFallback('nodeIKernelRichMediaService/downloadRichMediaInVisit', { downReq }, preferredPeerId);
}

export function triggerDownloadRichMedia(
  msgRecord: any,
  el: any,
  downloadType: number,
  thumbSize: number,
  preferredPeerId?: number,
  triggerType = 1,
): boolean {
  if (!msgRecord?.msgId || !el?.elementId) return false;

  const targetFilePath = String(el.picElement?.sourcePath ?? el.videoElement?.filePath ?? '');

  const getReq = {
    msgId: String(msgRecord.msgId),
    peerUid: String(msgRecord.peerUid ?? ''),
    chatType: Number(msgRecord.chatType ?? 2),
    elementId: String(el.elementId),
    downloadType,
    thumbSize,
    filePath: targetFilePath,
    fileModelId: '0',
    downSourceType: 0,
    triggerType,
  };

  const session = getNTWrapperSession();
  if (session && typeof session.getMsgService === 'function') {
    try {
      const msgSvc = session.getMsgService();
      if (msgSvc && typeof msgSvc.downloadRichMedia === 'function') {
        msgSvc.downloadRichMedia(getReq);
        return true;
      }
    } catch (e: any) {
      log('Native downloadRichMedia error:', e?.message ?? e);
      if (String(e?.message ?? '').includes('not valid') || String(e?.message ?? '').includes('session')) {
        resetNTWrapperSession();
      }
    }
  }

  return dispatchNtApiIpcFallback('nodeIKernelMsgService/downloadRichMedia', { getReq }, preferredPeerId);
}

/**
 * Waits for either onRichMediaDownloadComplete or a valid file appearing on disk at one of watchPaths.
 */
export function waitForNativeDownload(opts: {
  msgId: string;
  elementId: string;
  watchPaths: string[];
  isValidFile: (filePath: string) => boolean;
  timeoutMs: number;
}): Promise<{ ok: boolean; filePath?: string; errCode?: number; errMsg?: string }> {
  const { msgId, elementId, watchPaths, isValidFile, timeoutMs } = opts;

  return new Promise(resolve => {
    let settled = false;
    const sizeTracker = new Map<string, number>();

    const finish = (result: { ok: boolean; filePath?: string; errCode?: number; errMsg?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      activeWaiters.delete(waiter);
      resolve(result);
    };

    const waiter: DownloadWaiter = {
      msgId,
      elementId,
      resolve: info => {
        if (info.fileErrCode === 0 && info.filePath && isValidFile(info.filePath)) {
          finish({ ok: true, filePath: info.filePath, errCode: 0 });
          return;
        }
        // Sometimes QQNT writes to a watchPath even when notifyInfo.filePath is empty
        if (info.fileErrCode === 0) {
          for (const p of watchPaths) {
            if (isValidFile(p)) {
              finish({ ok: true, filePath: p, errCode: 0 });
              return;
            }
          }
        }
        finish({
          ok: false,
          filePath: info.filePath,
          errCode: info.fileErrCode,
          errMsg: info.fileErrMsg,
        });
      },
    };

    activeWaiters.add(waiter);

    const poller = setInterval(() => {
      for (const p of watchPaths) {
        try {
          if (!fs.existsSync(p)) continue;
          const st = fs.statSync(p);
          if (!st.isFile() || st.size < 32) continue;
          const prevSize = sizeTracker.get(p);
          sizeTracker.set(p, st.size);
          // Require two consecutive identical sizes (or already valid header on second tick) to avoid reading partial writes
          if (prevSize === st.size && isValidFile(p)) {
            finish({ ok: true, filePath: p, errCode: 0 });
            return;
          }
        } catch {
          // ignore race while file is being written
        }
      }
    }, 120);

    const timer = setTimeout(() => {
      // One last check right at timeout
      for (const p of watchPaths) {
        if (isValidFile(p)) {
          finish({ ok: true, filePath: p, errCode: 0 });
          return;
        }
      }
      finish({ ok: false, errCode: -1, errMsg: 'timeout' });
    }, timeoutMs);
  });
}
