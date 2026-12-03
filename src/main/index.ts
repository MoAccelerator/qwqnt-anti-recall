import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, app, dialog, ipcMain, shell, type WebContents } from 'electron';
import {
  RICH_MEDIA_DOWNLOAD_TYPE,
  notifyRichMediaDownloadComplete,
  setNativeMediaLogger,
} from './nativeMedia';
import { ImageRecoveryManager, type ImageRecoveryResult, isValidImageFile } from './imageRecovery';
import {
  VideoRecoveryManager,
  hasVideoElements,
  hydrateVideoElementsForRuntime,
  mergeVideoFields,
  prepareRecordVideoForStorage,
} from './videoRecovery';
import { queryRecalledPage, type ViewerPageRequest } from './viewerStore';

type DbStorageType = 'json' | 'ldb';
type EffectiveStorage = 'json' | 'level';

interface AntiRecallConfig {
  mainColor: string;
  saveDb: boolean;
  dbStorageType: DbStorageType;
  saveImagesToDataDir: boolean;
  preDownloadImages: boolean;
  preDownloadVideos: boolean;
  videoPreDownloadMaxSizeMB: number;
  rkeyServerUrl: string;
  enableShadow: boolean;
  enableTip: boolean;
  isAntiRecallSelfMsg: boolean;
  enablePeriodicCleanup: boolean;
  maxMsgSaveLimit: number;
  deleteMsgCountPerTime: number;
}

interface StorageStatus {
  effective: EffectiveStorage;
  requested: DbStorageType;
  error?: string;
}

interface CachedMsgRecord {
  id: string;
  sender?: string;
  msg: any;
}

interface PatchedWindowMeta {
  win: BrowserWindow;
  originalSend: (channel: string, ...args: any[]) => any;
  lastNtApiChannel?: string;
  lastNtApiEventName?: string;
}

console.log('%c[Anti-Recall]', 'background:#ffdc00;color:#000000D9;padding:2px 4px;border-radius:4px;', 'Main loaded');

const PLUGIN_ID = 'qwqnt-anti-recall';

function getConfigDir(): string {
  const configs = (globalThis as any)?.qwqnt?.framework?.paths?.configs as string | undefined;
  return configs ? path.join(configs, PLUGIN_ID) : path.join(app.getPath('userData'), 'qwqnt-storage', 'config', PLUGIN_ID);
}

function getDataDir(): string {
  const data = (globalThis as any)?.qwqnt?.framework?.paths?.data as string | undefined;
  return data ? path.join(data, PLUGIN_ID) : path.join(app.getPath('userData'), 'qwqnt-storage', 'data', PLUGIN_ID);
}

let configPath = '';
const configDir = getConfigDir();
const dataDir = getDataDir();
const imagesDir = path.join(dataDir, 'images');

const jsonDbPath = path.join(dataDir, 'qq-recalled-db.json');
const levelDbPath = path.join(dataDir, 'qq-recalled-db.ldb');
const logFilePath = path.join(dataDir, 'anti-recall.log');

function formatLogArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function log(...args: unknown[]): void {
  console.log('\x1B[32m%s\x1B[0m', 'Anti-Recall:', ...args);
  try {
    if (fs.existsSync(logFilePath) && fs.statSync(logFilePath).size > 512 * 1024) {
      fs.renameSync(logFilePath, `${logFilePath}.old`);
    }
    const line = `${new Date().toISOString()} ${args.map(formatLogArg).join(' ')}\n`;
    fs.appendFileSync(logFilePath, line, 'utf-8');
  } catch {
    // ignore file logging errors
  }
}

setNativeMediaLogger(log);
const imageRecovery = new ImageRecoveryManager(dataDir, log);
const videoRecovery = new VideoRecoveryManager(dataDir, log);
let viewerWindow: BrowserWindow | null = null;
const recentRecallLogMap = new Map<string, number>();

const DEFAULT_CONFIG: AntiRecallConfig = {
  mainColor: '#ff6d6d',
  saveDb: false,
  dbStorageType: 'ldb',
  saveImagesToDataDir: false,
  preDownloadImages: false,
  preDownloadVideos: true,
  videoPreDownloadMaxSizeMB: 50,
  rkeyServerUrl: '',
  enableShadow: true,
  enableTip: true,
  isAntiRecallSelfMsg: false,
  enablePeriodicCleanup: true,
  maxMsgSaveLimit: 10_000,
  deleteMsgCountPerTime: 500,
};

let config: AntiRecallConfig = { ...DEFAULT_CONFIG };

let effectiveStorage: EffectiveStorage = 'json';
let levelDb: any = null;
let jsonDb: Record<string, unknown> | null = null;
let levelError: string | null = null;

function writeDefaultConfig(): void {
  fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf-8');
}

function readConfig(): AntiRecallConfig {
  if (!fs.existsSync(configPath)) {
    writeDefaultConfig();
    return { ...DEFAULT_CONFIG };
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf-8')) as AntiRecallConfig;
}

function syncImageRecoveryConfig(): void {
  imageRecovery.configure({
    saveImagesToDataDir: config.saveImagesToDataDir === true,
    rkeyServerUrl: config.rkeyServerUrl ?? '',
  });
  videoRecovery.configure({
    preDownloadVideos: config.preDownloadVideos !== false,
    videoPreDownloadMaxSizeMB: config.videoPreDownloadMaxSizeMB ?? 50,
    saveImagesToDataDir: config.saveImagesToDataDir === true,
  });
}

async function tryOpenLevelDb(): Promise<boolean> {
  if (levelDb) return true;
  if (config.dbStorageType !== 'ldb') return false;

  levelError = null;
  try {
    const mod = (await import('level')) as any;
    const LevelCtor = mod.Level ?? mod.default;
    levelDb = new LevelCtor(levelDbPath, { valueEncoding: 'utf8' });
    effectiveStorage = 'level';
    log('Using LevelDB storage:', levelDbPath);
    return true;
  } catch (e: any) {
    levelError = e?.message ?? String(e);
    log('LevelDB unavailable:', levelError);
    return false;
  }
}

function closeLevelDb(): void {
  if (!levelDb) return;
  try {
    void levelDb.close?.();
  } catch {
    // ignore
  }
  levelDb = null;
  effectiveStorage = 'json';
}

async function ensureJsonDbLoaded(): Promise<void> {
  if (jsonDb !== null) return;
  try {
    jsonDb = JSON.parse(fs.readFileSync(jsonDbPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    jsonDb = {};
  }
}

function flushJsonDb(): void {
  if (effectiveStorage === 'level') return;
  if (!jsonDb) return;
  fs.mkdirSync(path.dirname(jsonDbPath), { recursive: true });
  fs.writeFileSync(jsonDbPath, JSON.stringify(jsonDb), 'utf-8');
}

async function ensureStorageReady(): Promise<void> {
  if (!config.saveDb) return;

  if (config.dbStorageType === 'ldb') {
    const ok = await tryOpenLevelDb();
    if (!ok) {
      effectiveStorage = 'json';
      await ensureJsonDbLoaded();
      log('LevelDB failed, using JSON storage');
    }
    return;
  }

  closeLevelDb();
  effectiveStorage = 'json';
  await ensureJsonDbLoaded();
}

async function saveToDb(record: CachedMsgRecord, overwrite = false): Promise<void> {
  if (!config.saveDb) return;
  await ensureStorageReady();

  const storableRecord = prepareRecordVideoForStorage(record, imagesDir, config.saveImagesToDataDir === true);

  if (effectiveStorage === 'level' && levelDb) {
    if (!overwrite) {
      try {
        await levelDb.get(storableRecord.id);
        return;
      } catch {
        // not found, proceed to put
      }
    }
    try {
      await levelDb.put(storableRecord.id, JSON.stringify(storableRecord));
    } catch (e) {
      log('Failed saving record to LevelDB:', storableRecord.id, e);
    }
    return;
  }

  if (!jsonDb) return;
  if (overwrite || !(storableRecord.id in jsonDb)) {
    jsonDb[storableRecord.id] = storableRecord;
    flushJsonDb();
  }
}

async function readFromDb(id: string): Promise<CachedMsgRecord | null> {
  if (!config.saveDb) return null;
  await ensureStorageReady();

  if (effectiveStorage === 'level' && levelDb) {
    try {
      const v = await levelDb.get(id);
      return JSON.parse(v) as CachedMsgRecord;
    } catch {
      return null;
    }
  }

  if (!jsonDb) return null;
  return ((jsonDb as any)[id] as CachedMsgRecord) ?? null;
}

const msgFlowCache: CachedMsgRecord[] = [];
const recalledCache: CachedMsgRecord[] = [];
const patchedWindowMap = new Map<number, PatchedWindowMeta>();

function cloneMsgValue(val: any): any {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Uint8Array) return new Uint8Array(val);
  if (Buffer.isBuffer(val)) return Buffer.from(val);
  if (val instanceof Map) {
    const m = new Map();
    for (const [k, v] of val.entries()) m.set(k, cloneMsgValue(v));
    return m;
  }
  if (Array.isArray(val)) return val.map(cloneMsgValue);

  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    out[k] = cloneMsgValue(val[k]);
  }
  return out;
}

function isRevokeMsg(msg: any): boolean {
  if (!msg || msg.msgType !== 5 || msg.subMsgType !== 4) return false;
  const revoke = msg.elements?.[0]?.grayTipElement?.revokeElement;
  if (!revoke) return false;
  return config.isAntiRecallSelfMsg || !revoke.isSelfOperate;
}

function hasPicElements(msg: any): boolean {
  return Array.isArray(msg?.elements) && msg.elements.some((el: any) => Boolean(el?.picElement));
}

function mergePicFields(prevMsg: any, nextMsg: any): any {
  if (!Array.isArray(prevMsg?.elements) || !Array.isArray(nextMsg?.elements)) return nextMsg;

  for (let i = 0; i < nextMsg.elements.length; i++) {
    const nextPic = nextMsg.elements[i]?.picElement;
    if (!nextPic) continue;

    const prevEl =
      prevMsg.elements.find((e: any) => e?.elementId && e.elementId === nextMsg.elements[i]?.elementId) ??
      prevMsg.elements[i];
    const prevPic = prevEl?.picElement;
    if (!prevPic) continue;

    if (!nextPic.originImageUrl && prevPic.originImageUrl) nextPic.originImageUrl = prevPic.originImageUrl;
    if (!nextPic.fileUuid && prevPic.fileUuid) nextPic.fileUuid = prevPic.fileUuid;
    if (!nextPic.md5HexStr && prevPic.md5HexStr) nextPic.md5HexStr = prevPic.md5HexStr;
    if (!nextPic.sourcePath && prevPic.sourcePath) nextPic.sourcePath = prevPic.sourcePath;
    if (
      (!nextPic.thumbPath || (nextPic.thumbPath instanceof Map && nextPic.thumbPath.size === 0)) &&
      prevPic.thumbPath instanceof Map &&
      prevPic.thumbPath.size > 0
    ) {
      nextPic.thumbPath = new Map(prevPic.thumbPath);
    }
  }
  return nextMsg;
}

function upsertMsgFlowCache(msg: any): void {
  if (!msg?.msgId || isRevokeMsg(msg)) return;
  const msgId = String(msg.msgId);
  const idx = msgFlowCache.findIndex(x => x.id === msgId);
  if (idx === -1) {
    msgFlowCache.push({ id: msgId, sender: msg.peerUid, msg });
  } else {
    const mergedPic = mergePicFields(msgFlowCache[idx].msg, msg);
    const merged = mergeVideoFields(msgFlowCache[idx].msg, mergedPic);
    msgFlowCache[idx] = { id: msgId, sender: msg.peerUid ?? msgFlowCache[idx].sender, msg: merged };
  }

  if (config.enablePeriodicCleanup) {
    if (config.maxMsgSaveLimit == null) config.maxMsgSaveLimit = 10_000;
    if (config.deleteMsgCountPerTime == null) config.deleteMsgCountPerTime = 500;
    if (msgFlowCache.length > config.maxMsgSaveLimit) {
      msgFlowCache.splice(0, config.deleteMsgCountPerTime);
    }
  }
}

function upsertRecalledCache(record: CachedMsgRecord): void {
  const idx = recalledCache.findIndex(x => x.id === record.id);
  if (idx === -1) recalledCache.push(record);
  else recalledCache[idx] = record;
}

/**
 * Looks up ONLY already-confirmed recalled messages (never promotes normal msgFlowCache entries).
 */
function findConfirmedRecalledInMemory(msgId: string): CachedMsgRecord | null {
  return recalledCache.find(x => x.id === msgId) ?? null;
}

/**
 * Only called when a genuine revoke gray-tip message (isRevokeMsg === true) has been confirmed.
 * Resolves the original message from recalledCache -> msgFlowCache -> DB and promotes it into recalledCache.
 */
async function promoteOriginalForRecall(msgId: string): Promise<{ record: CachedMsgRecord; source: string } | null> {
  const fromRecalled = recalledCache.find(x => x.id === msgId);
  if (fromRecalled) return { record: fromRecalled, source: 'old msg' };

  const fromFlow = msgFlowCache.find(x => x.id === msgId);
  if (fromFlow) {
    upsertRecalledCache(fromFlow);
    return { record: fromFlow, source: 'msgFlow' };
  }

  const fromDb = await readFromDb(msgId);
  if (fromDb) {
    upsertRecalledCache(fromDb);
    return { record: fromDb, source: 'dbMsg' };
  }

  return null;
}

function applyRecoveredMsgToSlot(targetSlot: any, recovered: any): void {
  for (const k in recovered) {
    if (['msgSeq', 'cntSeq', 'clientSeq', 'sendStatus', 'emojiLikesList'].includes(k)) continue;

    const v = recovered[k];
    const old = targetSlot[k];

    let next = v;
    if (['msgAttrs', 'msgMeta', 'generalFlags'].includes(k) && v && typeof v === 'object' && old && typeof old === 'object') {
      for (const kk in old) {
        if (Object.prototype.hasOwnProperty.call(old, kk)) delete old[kk];
      }
      next = Object.assign(old, v);
    }

    targetSlot[k] = next;
  }
}

function pushLateImageRefreshToWindow(
  meta: PatchedWindowMeta,
  recoveredMsg: any,
  results: ImageRecoveryResult[],
): void {
  if (!meta?.win || meta.win.isDestroyed()) return;
  const wcId = meta.win.webContents.id;
  const channel = meta.lastNtApiChannel ?? `RM_IPCFROM_MAIN${wcId}`;
  const eventName = meta.lastNtApiEventName ?? `ns-ntApi-${wcId}`;
  const msgId = String(recoveredMsg?.msgId ?? '');

  try {
    // 1. Emit synthetic onRichMediaDownloadComplete for each newly recovered element
    for (const r of results) {
      if (!r.recovered || !r.resolvedPath || !isValidImageFile(r.resolvedPath)) continue;
      let fileSize = '0';
      try {
        fileSize = String(fs.statSync(r.resolvedPath).size);
      } catch {
        // ignore
      }

      for (const pair of [
        { downType: RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL, thumbSize: 0 },
        { downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: 720 },
        { downType: RICH_MEDIA_DOWNLOAD_TYPE.THUMB, thumbSize: 198 },
      ]) {
        meta.originalSend(
          channel,
          { type: 'request', eventName },
          {
            cmdName: 'nodeIKernelMsgListener/onRichMediaDownloadComplete',
            cmdType: 'event',
            payload: {
              notifyInfo: {
                fileModelId: '0',
                msgElementId: r.elementId,
                msgId,
                fileId: '',
                fileProgress: fileSize,
                fileSpeed: 0,
                fileErrCode: 0,
                fileErrMsg: '',
                fileDownType: pair.downType,
                thumbSize: pair.thumbSize,
                filePath: r.resolvedPath,
                saveAsPath: '',
                totalSize: fileSize,
                trasferStatus: 4,
                step: 0,
                commonFileInfo: null,
                fileSrvErrCode: 0,
                clientMsg: '',
                businessId: 0,
                userTotalSpacePerDay: '0',
                userUsedSpacePerDay: '0',
                msgRecord: null,
                chatType: Number(recoveredMsg?.chatType ?? 2),
              },
            },
          },
        );
      }
    }

    // 2. Also emit onMsgInfoListUpdate with the refreshed recovered message so Vue re-renders the bubble
    meta.originalSend(
      channel,
      { type: 'request', eventName },
      {
        cmdName: 'nodeIKernelMsgListener/onMsgInfoListUpdate',
        cmdType: 'event',
        payload: { msgList: [cloneMsgValue(recoveredMsg)] },
      },
    );

    if (msgId) {
      meta.originalSend('LiteLoader.anti_recall.mainWindow.recallTip', msgId);
    }
  } catch (e) {
    log('Failed pushing late image refresh to window:', e);
  }
}

function broadcast(channel: string): void {
  for (const meta of patchedWindowMap.values()) {
    if (meta.win.isDestroyed()) continue;
    meta.originalSend(channel);
  }
}

let ipcDownloadAssistInstalled = false;

function setupIpcDownloadAssist(): void {
  if (ipcDownloadAssistInstalled) return;
  const interceptor = (globalThis as any).IpcInterceptor;
  if (!interceptor) return;
  ipcDownloadAssistInstalled = true;

  // Also observe onRichMediaDownloadComplete via IpcInterceptor in case a window wasn't patched yet
  if (typeof interceptor.onIpcSend === 'function') {
    interceptor.onIpcSend((...args: any[]) => {
      try {
        const wrapper = args?.[2];
        if (wrapper?.cmdName?.includes('onRichMediaDownloadComplete') && wrapper?.payload?.notifyInfo) {
          notifyRichMediaDownloadComplete(wrapper.payload.notifyInfo);
        }
      } catch {
        // ignore
      }
    });
  }

  // When renderer requests downloadRichMedia for a recalled message (e.g. scrolling to or clicking a recalled image),
  // QQNT's DB already replaced that msgId with a grayTip so native downloadRichMedia fails.
  // Assist it transparently via our saved msgRecord + native downloadRichMediaInVisit!
  if (typeof interceptor.onIpcReceive === 'function') {
    interceptor.onIpcReceive((...legacyArgs: any[]) => {
      try {
        const event = legacyArgs?.[0];
        const body = legacyArgs?.[3]?.[1];
        if (!body?.cmdName || !String(body.cmdName).includes('nodeIKernelMsgService/downloadRichMedia')) return;

        const payloadItem = Array.isArray(body.payload) ? body.payload[0] : null;
        const getReq = payloadItem?.getReq ?? payloadItem;
        const msgId = getReq?.msgId ? String(getReq.msgId) : '';
        if (!msgId) return;

        const senderWc = event?.sender as WebContents | undefined;
        const senderId = senderWc && !senderWc.isDestroyed() ? senderWc.id : undefined;

        void (async () => {
          // STRICT: Only assist messages ALREADY confirmed as recalled in this session (in recalledCache).
          // Never look up normal messages in msgFlowCache or promote them to recalledCache!
          const confirmed = findConfirmedRecalledInMemory(msgId);
          if (!confirmed?.msg || !hasPicElements(confirmed.msg)) return;

          const recovered = { ...cloneMsgValue(confirmed.msg), isOnlineMsg: true };
          const { results } = await imageRecovery.recoverMessageImages(recovered, {
            preferredPeerId: senderId,
          });
          if (!results.some(r => r.recovered)) return;

          const updatedRec: CachedMsgRecord = {
            id: confirmed.id,
            sender: confirmed.sender,
            msg: cloneMsgValue(recovered),
          };
          upsertRecalledCache(updatedRec);
          if (config.saveDb) await saveToDb(updatedRec, true);

          if (senderId != null) {
            const meta = patchedWindowMap.get(senderId);
            if (meta) pushLateImageRefreshToWindow(meta, recovered, results);
          }
        })();
      } catch {
        // ignore
      }
    });
  }

  log('Installed IPC recalled-media download assist via qwqnt-ipc-interceptor');
}

function patchWindow(win: BrowserWindow): void {
  if (!win?.webContents || win.isDestroyed()) return;
  if (viewerWindow && win === viewerWindow) return;
  const wc: any = win.webContents;
  if (wc.__antiRecallPatched) return;
  wc.__antiRecallPatched = true;

  const originalSend: (channel: string, ...args: any[]) => any =
    wc.__qqntim_original_object?.send?.bind(wc) ?? wc.send.bind(wc);

  const meta: PatchedWindowMeta = { win, originalSend };
  patchedWindowMap.set(wc.id, meta);
  win.on('closed', () => {
    patchedWindowMap.delete(wc.id);
  });

  setupIpcDownloadAssist();

  const wrappedSend = async (channel: string, ...args: any[]): Promise<any> => {
    try {
      if (
        channel.startsWith('RM_IPCFROM_MAIN') &&
        typeof args[1]?.cmdName === 'string' &&
        args[1].cmdName.startsWith('nodeIKernel')
      ) {
        meta.lastNtApiChannel = channel;
        if (typeof args[0]?.eventName === 'string') {
          meta.lastNtApiEventName = args[0].eventName;
        }
      }

      if (args.length >= 2) {
        // 1. Forward native download completion events to our waiter registry
        if (
          args[1]?.cmdName &&
          String(args[1].cmdName).includes('onRichMediaDownloadComplete') &&
          args[1]?.payload?.notifyInfo
        ) {
          notifyRichMediaDownloadComplete(args[1].payload.notifyInfo);
        }

        // 2. msgList update: history load / scroll recovery + caching non-recalled history msgs
        const hasMsgListUpdate = args.some(
          x => x && Object.prototype.hasOwnProperty.call(x, 'msgList') && Array.isArray(x.msgList) && x.msgList.length > 0,
        );

        if (hasMsgListUpdate && Array.isArray(args[1]?.msgList)) {
          let peerUid = '';
          const recalledIndices: number[] = [];

          for (let i = 0; i < args[1].msgList.length; i++) {
            const msg = args[1].msgList[i];
            if (msg?.peerUid) peerUid = msg.peerUid;
            if (isRevokeMsg(msg)) {
              recalledIndices.push(i);
            } else if (msg?.msgId) {
              // Cache normal history messages so subsequent recalls within the 2-min window are captured too
              upsertMsgFlowCache(msg);
            }
          }

          if (recalledIndices.length > 0) {
            await Promise.all(
              recalledIndices.map(async idx => {
                const recalledSlot = args[1].msgList[idx];
                const msgId = String(recalledSlot.msgId);
                const found = await promoteOriginalForRecall(msgId);
                if (!found?.record?.msg || typeof found.record.msg !== 'object') return;

                const recovered = { ...cloneMsgValue(found.record.msg), isOnlineMsg: true };
                if (hasVideoElements(recovered)) {
                  hydrateVideoElementsForRuntime(recovered, imagesDir);
                }
                const { completed, results } = await imageRecovery.recoverMessageImages(recovered, {
                  waitBudgetMs: 3000,
                  preferredPeerId: wc.id,
                  onLateComplete: lateResults => {
                    const updatedRec: CachedMsgRecord = {
                      id: msgId,
                      sender: found.record.sender ?? recovered.peerUid,
                      msg: cloneMsgValue(recovered),
                    };
                    upsertRecalledCache(updatedRec);
                    if (config.saveDb) void saveToDb(updatedRec, true);
                    pushLateImageRefreshToWindow(meta, recovered, lateResults);
                  },
                });

                if (completed && results.some(r => r.recovered)) {
                  const updatedRec: CachedMsgRecord = {
                    id: msgId,
                    sender: found.record.sender ?? recovered.peerUid,
                    msg: cloneMsgValue(recovered),
                  };
                  upsertRecalledCache(updatedRec);
                  if (config.saveDb) void saveToDb(updatedRec, true);
                }

                log(`Detected recall, intercepted and recovered from ${found.source} (msgId=${msgId})`);
                applyRecoveredMsgToSlot(recalledSlot, recovered);
              }),
            );
          }

          originalSend(
            'LiteLoader.anti_recall.mainWindow.recallTipList',
            recalledCache.filter(x => x.sender === peerUid || x?.sender == null).map(x => x.id),
          );
        }

        // 3. cmdName update: realtime recall detection & incoming message caching
        const hasCmd = args.some(x => x && Object.prototype.hasOwnProperty.call(x, 'cmdName') && x.cmdName != null);
        if (hasCmd) {
          const payloadWrapper = args[1];
          if (!payloadWrapper) return originalSend(channel, ...args);

          const cmdName = String(payloadWrapper.cmdName ?? '');

          if (
            (cmdName.includes('onMsgInfoListUpdate') || cmdName.includes('onActiveMsgInfoUpdate')) &&
            Array.isArray(payloadWrapper.payload?.msgList)
          ) {
            const msgList: any[] = payloadWrapper.payload.msgList;
            const interceptedMsgs: Array<{ msgId: string; record: CachedMsgRecord }> = [];

            for (let i = msgList.length - 1; i >= 0; i--) {
              const item = msgList[i];
              if (isRevokeMsg(item)) {
                const recallId = String(item.msgId);
                originalSend('LiteLoader.anti_recall.mainWindow.recallTip', recallId);

                const found = await promoteOriginalForRecall(recallId);
                if (found?.record) {
                  upsertRecalledCache(found.record);
                  if (config.saveDb) await saveToDb(found.record, false);
                  interceptedMsgs.push({ msgId: recallId, record: found.record });
                }

                msgList.splice(i, 1);
                const nowMs = Date.now();
                const lastLogged = recentRecallLogMap.get(recallId) ?? 0;
                if (nowMs - lastLogged > 2000) {
                  recentRecallLogMap.set(recallId, nowMs);
                  if (recentRecallLogMap.size > 200) {
                    const firstKey = recentRecallLogMap.keys().next().value;
                    if (firstKey) recentRecallLogMap.delete(firstKey);
                  }
                  log('Detected recall, intercepted:', recallId);
                }
              } else if (item?.msgId) {
                upsertMsgFlowCache(item);
              }
            }

            if (msgList.length === 0 && interceptedMsgs.length > 0) {
              args[1].cmdName = 'none';
            }

            // Recover images & videos for all intercepted recalls right away
            if (interceptedMsgs.length > 0) {
              await Promise.all(
                interceptedMsgs.map(async ({ msgId, record }) => {
                  if (!record?.msg) return;
                  if (hasVideoElements(record.msg)) {
                    const videoCopy = cloneMsgValue(record.msg);
                    videoRecovery.recoverRecalledVideos(videoCopy, wc.id);
                    const updatedVideoRec: CachedMsgRecord = {
                      id: msgId,
                      sender: record.sender ?? videoCopy.peerUid,
                      msg: videoCopy,
                    };
                    upsertRecalledCache(updatedVideoRec);
                    if (config.saveDb) await saveToDb(updatedVideoRec, true);
                  }
                  if (!hasPicElements(record.msg)) return;
                  const recovered = { ...cloneMsgValue(record.msg), isOnlineMsg: true };
                  const { completed, results } = await imageRecovery.recoverMessageImages(recovered, {
                    waitBudgetMs: 3500,
                    preferredPeerId: wc.id,
                    onLateComplete: lateResults => {
                      const updatedRec: CachedMsgRecord = {
                        id: msgId,
                        sender: record.sender ?? recovered.peerUid,
                        msg: cloneMsgValue(recovered),
                      };
                      upsertRecalledCache(updatedRec);
                      if (config.saveDb) void saveToDb(updatedRec, true);
                      pushLateImageRefreshToWindow(meta, recovered, lateResults);
                    },
                  });

                  if (completed && results.some(r => r.recovered)) {
                    const updatedRec: CachedMsgRecord = {
                      id: msgId,
                      sender: record.sender ?? recovered.peerUid,
                      msg: cloneMsgValue(recovered),
                    };
                    upsertRecalledCache(updatedRec);
                    if (config.saveDb) await saveToDb(updatedRec, true);
                    // Refresh live view if the original bubble in the current window was still showing a spinner
                    pushLateImageRefreshToWindow(meta, recovered, results);
                  }
                }),
              );
            }
          } else if (
            (payloadWrapper.payload &&
              (cmdName.includes('onRecvMsg') || cmdName.includes('onRecvActiveMsg')) &&
              Array.isArray(payloadWrapper.payload.msgList)) ||
            (cmdName.includes('onAddSendMsg') && payloadWrapper.payload?.msgRecord != null)
          ) {
            const list: any[] = Array.isArray(payloadWrapper.payload.msgList)
              ? payloadWrapper.payload.msgList
              : [payloadWrapper.payload.msgRecord];

            for (const msg of list) {
              upsertMsgFlowCache(msg);
              if (config.preDownloadImages && hasPicElements(msg)) {
                imageRecovery.enqueuePreDownload(msg);
              }
              if (config.preDownloadVideos !== false && hasVideoElements(msg)) {
                videoRecovery.enqueuePreDownload(msg, wc.id);
              }
            }
          }
        }
      }
    } catch (e) {
      log(
        'NTQQ Anti-Recall Error: ',
        e,
        'Please report this to https://github.com/xh321/LiteLoaderQQNT-Anti-Recall/issues, thank you',
      );
    }

    return originalSend(channel, ...args);
  };

  if (wc.__qqntim_original_object) wc.__qqntim_original_object.send = wrappedSend;
  else wc.send = wrappedSend;

  log('NTQQ Anti-Recall patched for window:', win.id);
}

function openRecallViewerWindow(): void {
  if (viewerWindow && !viewerWindow.isDestroyed()) {
    if (viewerWindow.isMinimized()) viewerWindow.restore();
    viewerWindow.focus();
    return;
  }

  const preloadPath = path.resolve(__dirname, '../preload/viewer.cjs');
  const htmlPath = path.resolve(__dirname, '../renderer/viewer.html');

  viewerWindow = new BrowserWindow({
    width: 1060,
    height: 720,
    minWidth: 780,
    minHeight: 540,
    title: '防撤回消息查看器',
    backgroundColor: '#111218',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  viewerWindow.setMenuBarVisibility(false);
  viewerWindow.on('closed', () => {
    viewerWindow = null;
  });

  void viewerWindow.loadFile(htmlPath);
}

function registerIpcHandlers(): void {
  ipcMain.handle('LiteLoader.anti_recall.getNowConfig', async () => config);

  ipcMain.handle('LiteLoader.anti_recall.getStorageStatus', async (): Promise<StorageStatus> => {
    if (config.saveDb && config.dbStorageType === 'ldb') await ensureStorageReady();
    return {
      effective: effectiveStorage,
      requested: config.dbStorageType,
      error: levelError ?? undefined,
    };
  });

  ipcMain.handle('LiteLoader.anti_recall.openRecallViewer', async () => {
    openRecallViewerWindow();
  });

  ipcMain.handle('LiteLoader.anti_recall.getRecalledPage', async (_event, req: ViewerPageRequest = {}) => {
    if (config.saveDb) await ensureStorageReady();
    return await queryRecalledPage({
      req,
      recalledCache,
      saveDb: config.saveDb,
      effectiveStorage,
      levelDb,
      jsonDb,
      imagesDir,
    });
  });

  ipcMain.handle('LiteLoader.anti_recall.openMediaFile', async (_event, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
        return { ok: false, error: '文件不存在或已被清理' };
      }
      const err = await shell.openPath(filePath);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  ipcMain.handle('LiteLoader.anti_recall.revealMediaFile', async (_event, filePath: string) => {
    try {
      if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
        return { ok: false, error: '文件不存在或已被清理' };
      }
      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  ipcMain.handle('LiteLoader.anti_recall.deleteRecalledRecord', async (_event, msgId: string) => {
    const id = String(msgId ?? '');
    if (!id) return { ok: false };
    const idx = recalledCache.findIndex(x => x.id === id);
    if (idx !== -1) recalledCache.splice(idx, 1);

    if (config.saveDb) {
      await ensureStorageReady();
      if (effectiveStorage === 'level' && levelDb) {
        try {
          await levelDb.del(id);
        } catch {
          // ignore
        }
      } else if (jsonDb && id in jsonDb) {
        delete jsonDb[id];
        flushJsonDb();
      }
    }
    return { ok: true };
  });

  ipcMain.handle('LiteLoader.anti_recall.saveConfig', async (_event, newConfig: AntiRecallConfig) => {
    const prevStorage = config.dbStorageType;
    config = { ...DEFAULT_CONFIG, ...newConfig };

    if (config.dbStorageType !== 'ldb' && prevStorage === 'ldb') closeLevelDb();
    syncImageRecoveryConfig();
    broadcast('LiteLoader.anti_recall.mainWindow.repatchCss');

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
  });

  ipcMain.handle('LiteLoader.anti_recall.clearDb', async () => {
    const res = await dialog.showMessageBox({
      type: 'warning',
      title: '警告',
      message: '清空所有已储存的撤回消息后不可恢复，是否确认清空？',
      buttons: ['确定', '取消'],
      cancelId: 1,
    });

    if (res.response !== 0) return;

    jsonDb = {};
    recalledCache.length = 0;
    try {
      if (levelDb) {
        await levelDb.clear();
        await levelDb.close();
        levelDb = null;
      }
      closeLevelDb();

      if (fs.existsSync(jsonDbPath)) fs.unlinkSync(jsonDbPath);
      if (fs.existsSync(levelDbPath)) fs.rmSync(levelDbPath, { recursive: true, force: true });
      if (fs.existsSync(imagesDir)) fs.rmSync(imagesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    await dialog.showMessageBox({
      type: 'info',
      title: '提示',
      message: '清空完毕，之前保存的所有已撤回消息均被删除，重启 QQ 后就能看见效果。',
      buttons: ['确定'],
    });
  });
}

async function initStorageIfNeeded(): Promise<void> {
  if (!config.saveDb) return;
  await ensureStorageReady();
}

async function init(): Promise<void> {
  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  configPath = path.join(configDir, 'config.json');
  config = readConfig();

  if (config.mainColor == null) config.mainColor = '#ff6d6d';
  if (config.dbStorageType == null) config.dbStorageType = 'json';
  if (config.saveImagesToDataDir == null) config.saveImagesToDataDir = false;
  if (config.preDownloadImages == null) config.preDownloadImages = false;
  if (config.preDownloadVideos == null) config.preDownloadVideos = true;
  if (config.videoPreDownloadMaxSizeMB == null) config.videoPreDownloadMaxSizeMB = 50;
  if (config.rkeyServerUrl == null) config.rkeyServerUrl = '';
  if (config.enableShadow == null) config.enableShadow = true;
  if (config.enableTip == null) config.enableTip = true;
  if (config.enablePeriodicCleanup == null) config.enablePeriodicCleanup = true;
  if (config.maxMsgSaveLimit == null) config.maxMsgSaveLimit = 10_000;
  if (config.deleteMsgCountPerTime == null) config.deleteMsgCountPerTime = 500;

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');

  syncImageRecoveryConfig();
  registerIpcHandlers();
  await initStorageIfNeeded();

  (qwqnt as any).main.hooks.whenBrowserWindowCreated.peek((w: BrowserWindow) => patchWindow(w));
  for (const w of BrowserWindow.getAllWindows()) {
    if (w && !w.isDestroyed()) patchWindow(w);
  }
}

void init();
