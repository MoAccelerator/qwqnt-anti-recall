type ViewerMediaFilter = 'all' | 'image' | 'video' | 'file';

type ViewerMsgPart =
  | { type: 'text'; text: string }
  | { type: 'at'; text: string }
  | { type: 'face'; faceId: number; text: string }
  | { type: 'reply'; senderName: string; text: string }
  | { type: 'image'; path: string; exists: boolean; fileName: string; width: number; height: number }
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
  | { type: 'file'; path: string; exists: boolean; fileName: string; fileSize: number }
  | { type: 'ptt'; duration: number; text: string }
  | { type: 'forward'; title: string; previews: string[] }
  | { type: 'ark'; title: string; desc: string; url: string }
  | { type: 'unknown'; label: string };

interface ViewerRecalledItem {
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

interface ViewerSessionSummary {
  peerUid: string;
  peerName: string;
  chatType: number;
  count: number;
  latestTime: number;
}

interface ViewerPageResponse {
  items: ViewerRecalledItem[];
  sessions: ViewerSessionSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  scannedCount: number;
  storageMode: 'level' | 'json' | 'memory';
  saveDbEnabled: boolean;
}

const state = {
  items: [] as ViewerRecalledItem[],
  itemIdSet: new Set<string>(),
  sessions: new Map<string, ViewerSessionSummary>(),
  selectedPeerUid: '',
  keyword: '',
  mediaFilter: 'all' as ViewerMediaFilter,
  nextCursor: null as string | null,
  hasMore: false,
  loading: false,
  totalScanned: 0,
  storageMode: 'memory' as 'level' | 'json' | 'memory',
  saveDbEnabled: true,
};

const lightboxState = {
  filePath: '',
  scale: 1,
  tx: 0,
  ty: 0,
  dragging: false,
  startX: 0,
  startY: 0,
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const storageBadgeEl = $<HTMLElement>('storageBadge');
const searchInputEl = $<HTMLInputElement>('searchInput');
const mediaFilterTabsEl = $<HTMLElement>('mediaFilterTabs');
const sessionListEl = $<HTMLElement>('sessionList');
const refreshBtnEl = $<HTMLButtonElement>('refreshBtn');
const activeSessionTitleEl = $<HTMLElement>('activeSessionTitle');
const feedStatsEl = $<HTMLElement>('feedStats');
const clearFiltersBtnEl = $<HTMLButtonElement>('clearFiltersBtn');
const dbNoticeEl = $<HTMLElement>('dbNotice');
const feedListEl = $<HTMLElement>('feedList');
const loadMoreBtnEl = $<HTMLButtonElement>('loadMoreBtn');
const footerHintEl = $<HTMLElement>('footerHint');

const lightboxEl = $<HTMLElement>('lightbox');
const lightboxCaptionEl = $<HTMLElement>('lightboxCaption');
const lightboxStageEl = $<HTMLElement>('lightboxStage');
const lightboxImgEl = $<HTMLImageElement>('lightboxImg');
const lightboxResetBtnEl = $<HTMLButtonElement>('lightboxResetBtn');
const lightboxOpenBtnEl = $<HTMLButtonElement>('lightboxOpenBtn');
const lightboxRevealBtnEl = $<HTMLButtonElement>('lightboxRevealBtn');
const lightboxCloseBtnEl = $<HTMLButtonElement>('lightboxCloseBtn');

function toFileUrl(filePath: string): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/');
  const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function formatTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '未知时间';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '未知大小';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 10 || u === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[u]}`;
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return `rgba(255, 109, 109, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return `rgba(255, 109, 109, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

async function applyAccentTheme(): Promise<void> {
  try {
    const cfg = await window.anti_recall_viewer.getNowConfig<{ mainColor?: string }>();
    if (cfg?.mainColor) {
      document.documentElement.style.setProperty('--accent', cfg.mainColor);
      document.documentElement.style.setProperty('--accent-soft', hexToRgba(cfg.mainColor, 0.16));
    }
  } catch {
    // keep default theme color
  }
}

function mergeSessions(incoming: ViewerSessionSummary[]): void {
  for (const s of incoming) {
    const prev = state.sessions.get(s.peerUid);
    if (!prev) {
      state.sessions.set(s.peerUid, { ...s });
    } else {
      prev.count += s.count;
      if (s.latestTime > prev.latestTime) {
        prev.latestTime = s.latestTime;
        if (s.peerName && !s.peerName.startsWith('群聊 ') && !s.peerName.startsWith('好友 ')) {
          prev.peerName = s.peerName;
        }
      }
    }
  }
}

function renderSessions(): void {
  sessionListEl.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = `session-item${state.selectedPeerUid === '' ? ' active' : ''}`;
  allBtn.innerHTML = `
    <div class="session-item-main">
      <div class="session-name">全部会话</div>
      <div class="session-meta">按时间倒序浏览</div>
    </div>
    <span class="session-count">${state.items.length}</span>
  `;
  allBtn.addEventListener('click', () => {
    if (state.selectedPeerUid === '') return;
    state.selectedPeerUid = '';
    void loadPage(true);
  });
  sessionListEl.appendChild(allBtn);

  const sorted = [...state.sessions.values()].sort((a, b) => b.latestTime - a.latestTime);
  for (const s of sorted) {
    const btn = document.createElement('button');
    btn.className = `session-item${state.selectedPeerUid === s.peerUid ? ' active' : ''}`;

    const main = document.createElement('div');
    main.className = 'session-item-main';

    const nameEl = document.createElement('div');
    nameEl.className = 'session-name';
    nameEl.textContent = s.peerName;
    nameEl.title = `${s.peerName} (${s.peerUid})`;

    const metaEl = document.createElement('div');
    metaEl.className = 'session-meta';
    metaEl.textContent = `${s.chatType === 2 ? '群聊' : s.chatType === 1 ? '私聊' : '会话'} · ${formatTime(s.latestTime).slice(5, 16)}`;

    main.append(nameEl, metaEl);

    const badge = document.createElement('span');
    badge.className = 'session-count';
    badge.textContent = String(s.count);

    btn.append(main, badge);
    btn.addEventListener('click', () => {
      if (state.selectedPeerUid === s.peerUid) return;
      state.selectedPeerUid = s.peerUid;
      void loadPage(true);
    });
    sessionListEl.appendChild(btn);
  }
}

function renderMessageCard(item: ViewerRecalledItem): HTMLElement {
  const card = document.createElement('article');
  card.className = 'msg-card';
  card.dataset.msgId = item.id;

  const header = document.createElement('div');
  header.className = 'msg-card-header';

  const who = document.createElement('div');
  who.className = 'msg-card-who';

  const senderEl = document.createElement('span');
  senderEl.className = 'sender-name';
  senderEl.textContent = item.senderName;
  if (item.senderUin) senderEl.title = `QQ: ${item.senderUin}`;

  const peerChip = document.createElement('span');
  peerChip.className = 'peer-chip';
  peerChip.textContent = `${item.chatType === 2 ? '群' : '私'} · ${item.peerName}`;
  peerChip.title = `${item.peerName} (${item.peerUid})`;

  who.append(senderEl, peerChip);

  const meta = document.createElement('div');
  meta.className = 'msg-card-meta';

  const timeEl = document.createElement('span');
  timeEl.className = 'msg-time';
  timeEl.textContent = formatTime(item.msgTime);

  const delBtn = document.createElement('button');
  delBtn.className = 'ghost-btn danger';
  delBtn.textContent = '删除';
  delBtn.title = '从防撤回记录中移除此条消息';
  delBtn.addEventListener('click', async () => {
    if (!confirm('确认从防撤回记录中删除这条消息？')) return;
    await window.anti_recall_viewer.deleteRecalledRecord(item.id);
    state.items = state.items.filter(x => x.id !== item.id);
    state.itemIdSet.delete(item.id);
    card.remove();
    updateHeaderAndFooter();
  });

  meta.append(timeEl, delBtn);
  header.append(who, meta);

  const body = document.createElement('div');
  body.className = 'msg-body';

  let textGroup: HTMLDivElement | null = null;
  const flushTextGroup = () => {
    if (textGroup) {
      body.appendChild(textGroup);
      textGroup = null;
    }
  };
  const ensureTextGroup = () => {
    if (!textGroup) {
      textGroup = document.createElement('div');
      textGroup.className = 'msg-text-block';
    }
    return textGroup;
  };

  for (const part of item.parts) {
    if (part.type === 'text') {
      ensureTextGroup().appendChild(document.createTextNode(part.text));
      continue;
    }
    if (part.type === 'at') {
      const span = document.createElement('span');
      span.className = 'msg-at';
      span.textContent = part.text;
      ensureTextGroup().appendChild(span);
      continue;
    }
    if (part.type === 'face') {
      const span = document.createElement('span');
      span.className = 'msg-face';
      span.textContent = part.text;
      ensureTextGroup().appendChild(span);
      continue;
    }

    flushTextGroup();

    if (part.type === 'reply') {
      const box = document.createElement('div');
      box.className = 'msg-reply';
      box.textContent = part.senderName ? `引用 ${part.senderName}：${part.text}` : `引用：${part.text}`;
      body.appendChild(box);
      continue;
    }

    if (part.type === 'image') {
      const wrap = document.createElement('div');
      wrap.className = 'msg-image-wrap';
      if (part.exists && part.path) {
        const img = document.createElement('img');
        img.className = 'msg-image';
        img.loading = 'lazy';
        img.src = toFileUrl(part.path);
        img.alt = part.fileName;
        img.title = '点击查看大图';
        img.addEventListener('click', () => openLightbox(part.path, part.fileName));
        wrap.appendChild(img);
      } else {
        const tip = document.createElement('div');
        tip.className = 'media-missing-tip';
        tip.textContent = `图片本地文件缺失或已被清理（${part.fileName}）`;
        wrap.appendChild(tip);
      }
      body.appendChild(wrap);
      continue;
    }

    if (part.type === 'video') {
      const box = document.createElement('div');
      box.className = 'msg-video-box';

      if (part.exists && part.path) {
        const video = document.createElement('video');
        video.className = 'msg-video-player';
        video.controls = true;
        video.preload = 'metadata';
        video.src = toFileUrl(part.path);
        if (part.thumbExists && part.thumbPath) {
          video.poster = toFileUrl(part.thumbPath);
        }
        video.addEventListener('error', () => {
          const hint = document.createElement('div');
          hint.className = 'media-missing-tip';
          hint.textContent = '内嵌播放器无法解码该视频（可能是 HEVC/H.265 编码），请点击下方「系统播放器打开」。';
          box.appendChild(hint);
        });
        box.appendChild(video);
      } else {
        if (part.thumbExists && part.thumbPath) {
          const poster = document.createElement('img');
          poster.className = 'msg-video-poster';
          poster.src = toFileUrl(part.thumbPath);
          poster.alt = '视频封面';
          poster.addEventListener('click', () => openLightbox(part.thumbPath, `${part.fileName} (封面)`));
          box.appendChild(poster);
        }
        const tip = document.createElement('div');
        tip.className = 'media-missing-tip';
        tip.textContent = '撤回前该视频未下载到本地，仅保留封面/记录（可开启「自动预下载视频」避免后续遗漏）。';
        box.appendChild(tip);
      }

      const bar = document.createElement('div');
      bar.className = 'msg-media-bar';
      const dur = formatDuration(part.duration);
      const info = document.createElement('span');
      info.textContent = `视频 · ${part.fileName} (${formatBytes(part.fileSize)}${dur ? ` · ${dur}` : ''})`;

      const actions = document.createElement('div');
      actions.className = 'msg-media-actions';
      if (part.exists && part.path) {
        const openBtn = document.createElement('button');
        openBtn.className = 'ghost-btn';
        openBtn.textContent = '系统播放器打开';
        openBtn.addEventListener('click', () => void window.anti_recall_viewer.openMediaFile(part.path));

        const revealBtn = document.createElement('button');
        revealBtn.className = 'ghost-btn';
        revealBtn.textContent = '打开目录';
        revealBtn.addEventListener('click', () => void window.anti_recall_viewer.revealMediaFile(part.path));
        actions.append(openBtn, revealBtn);
      }
      bar.append(info, actions);
      box.appendChild(bar);
      body.appendChild(box);
      continue;
    }

    if (part.type === 'file') {
      const box = document.createElement('div');
      box.className = 'msg-file-card';

      const bar = document.createElement('div');
      bar.className = 'msg-media-bar';
      const title = document.createElement('span');
      title.textContent = `文件 · ${part.fileName} (${formatBytes(part.fileSize)})`;

      const actions = document.createElement('div');
      actions.className = 'msg-media-actions';
      if (part.exists && part.path) {
        const openBtn = document.createElement('button');
        openBtn.className = 'ghost-btn';
        openBtn.textContent = '打开';
        openBtn.addEventListener('click', () => void window.anti_recall_viewer.openMediaFile(part.path));
        const revealBtn = document.createElement('button');
        revealBtn.className = 'ghost-btn';
        revealBtn.textContent = '打开目录';
        revealBtn.addEventListener('click', () => void window.anti_recall_viewer.revealMediaFile(part.path));
        actions.append(openBtn, revealBtn);
      } else {
        const miss = document.createElement('span');
        miss.className = 'msg-card-sub';
        miss.textContent = '本地未下载';
        actions.appendChild(miss);
      }
      bar.append(title, actions);
      box.appendChild(bar);
      body.appendChild(box);
      continue;
    }

    if (part.type === 'ptt') {
      const box = document.createElement('div');
      box.className = 'msg-ptt-card';
      box.textContent = `语音消息 · ${part.duration} 秒${part.text ? `（转文字：${part.text}）` : ''}`;
      body.appendChild(box);
      continue;
    }

    if (part.type === 'forward') {
      const box = document.createElement('div');
      box.className = 'msg-forward-card';
      const title = document.createElement('strong');
      title.textContent = `合并转发 · ${part.title}`;
      box.appendChild(title);
      for (const line of part.previews) {
        const p = document.createElement('div');
        p.className = 'msg-card-sub';
        p.textContent = line;
        box.appendChild(p);
      }
      body.appendChild(box);
      continue;
    }

    if (part.type === 'ark') {
      const box = document.createElement('div');
      box.className = 'msg-ark-card';
      const title = document.createElement('strong');
      title.textContent = part.title;
      box.appendChild(title);
      if (part.desc) {
        const desc = document.createElement('div');
        desc.className = 'msg-card-sub';
        desc.textContent = part.desc;
        box.appendChild(desc);
      }
      if (part.url) {
        const url = document.createElement('div');
        url.className = 'msg-card-sub';
        url.textContent = part.url;
        box.appendChild(url);
      }
      body.appendChild(box);
      continue;
    }

    const unk = document.createElement('div');
    unk.className = 'msg-card-sub';
    unk.textContent = part.label;
    body.appendChild(unk);
  }

  flushTextGroup();
  card.append(header, body);
  return card;
}

function updateHeaderAndFooter(): void {
  const activeSession = state.selectedPeerUid ? state.sessions.get(state.selectedPeerUid) : null;
  activeSessionTitleEl.textContent = activeSession ? activeSession.peerName : '全部撤回记录';

  const hasFilter = Boolean(state.selectedPeerUid || state.keyword.trim() || state.mediaFilter !== 'all');
  clearFiltersBtnEl.classList.toggle('hidden', !hasFilter);
  dbNoticeEl.classList.toggle('hidden', state.saveDbEnabled);

  const modeLabel =
    state.storageMode === 'level' ? 'LevelDB' : state.storageMode === 'json' ? 'JSON' : '仅内存';
  storageBadgeEl.textContent = modeLabel;

  feedStatsEl.textContent = `已加载 ${state.items.length} 条${state.totalScanned > state.items.length ? `（已扫描 ${state.totalScanned} 条库记录）` : ''}`;

  loadMoreBtnEl.classList.toggle('hidden', !state.hasMore);
  loadMoreBtnEl.disabled = state.loading;
  loadMoreBtnEl.textContent = state.loading ? '正在加载...' : '加载更早记录';

  if (state.loading) {
    footerHintEl.textContent = '正在读取数据库...';
  } else if (state.hasMore) {
    footerHintEl.textContent = '仍有更早的历史记录可继续加载';
  } else if (state.items.length > 0) {
    footerHintEl.textContent = '已到达记录末尾';
  } else {
    footerHintEl.textContent = '';
  }
}

function renderEmptyIfNeeded(): void {
  if (state.items.length > 0) return;
  feedListEl.innerHTML = `
    <div class="empty-state">
      <div class="empty-state-title">${state.hasMore ? '当前扫描批次未命中筛选条件' : '暂无符合条件的撤回记录'}</div>
      <div>${state.hasMore ? '点击下方「加载更早记录」可继续向更早的历史库检索' : '可以尝试切换筛选条件或等待新的撤回消息'}</div>
    </div>
  `;
}

async function loadPage(reset: boolean): Promise<void> {
  if (state.loading) return;
  state.loading = true;

  if (reset) {
    state.items = [];
    state.itemIdSet.clear();
    state.nextCursor = null;
    state.hasMore = false;
    state.totalScanned = 0;
    feedListEl.innerHTML = '';
    if (!state.selectedPeerUid && !state.keyword.trim() && state.mediaFilter === 'all') {
      state.sessions.clear();
    }
  }

  updateHeaderAndFooter();

  try {
    const res = await window.anti_recall_viewer.getRecalledPage<ViewerPageResponse>({
      cursor: reset ? undefined : state.nextCursor ?? undefined,
      limit: 40,
      peerUid: state.selectedPeerUid || undefined,
      keyword: state.keyword.trim() || undefined,
      mediaFilter: state.mediaFilter,
    });

    state.storageMode = res.storageMode;
    state.saveDbEnabled = res.saveDbEnabled;
    state.nextCursor = res.nextCursor;
    state.hasMore = res.hasMore;
    state.totalScanned += res.scannedCount;

    mergeSessions(res.sessions);

    const frag = document.createDocumentFragment();
    for (const item of res.items) {
      if (state.itemIdSet.has(item.id)) continue;
      state.itemIdSet.add(item.id);
      state.items.push(item);
      frag.appendChild(renderMessageCard(item));
    }

    if (reset) feedListEl.innerHTML = '';
    feedListEl.appendChild(frag);
    renderSessions();
    renderEmptyIfNeeded();
  } catch (e) {
    feedListEl.innerHTML = `<div class="empty-state"><div class="empty-state-title">读取撤回记录失败</div><div>${String(e)}</div></div>`;
  } finally {
    state.loading = false;
    updateHeaderAndFooter();
  }
}

// Lightbox logic
function applyLightboxTransform(): void {
  lightboxImgEl.style.transform = `translate(${lightboxState.tx}px, ${lightboxState.ty}px) scale(${lightboxState.scale})`;
}

function resetLightboxTransform(): void {
  lightboxState.scale = 1;
  lightboxState.tx = 0;
  lightboxState.ty = 0;
  applyLightboxTransform();
}

function openLightbox(filePath: string, caption: string): void {
  lightboxState.filePath = filePath;
  lightboxCaptionEl.textContent = caption || filePath;
  lightboxImgEl.src = toFileUrl(filePath);
  resetLightboxTransform();
  lightboxEl.classList.remove('hidden');
  lightboxEl.setAttribute('aria-hidden', 'false');
}

function closeLightbox(): void {
  lightboxEl.classList.add('hidden');
  lightboxEl.setAttribute('aria-hidden', 'true');
  lightboxImgEl.src = '';
  lightboxState.filePath = '';
}

function bindEvents(): void {
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  searchInputEl.addEventListener('input', () => {
    state.keyword = searchInputEl.value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadPage(true), 260);
  });

  mediaFilterTabsEl.addEventListener('click', evt => {
    const btn = (evt.target as HTMLElement)?.closest<HTMLButtonElement>('.filter-pill');
    if (!btn) return;
    const filter = (btn.dataset.filter ?? 'all') as ViewerMediaFilter;
    if (filter === state.mediaFilter) return;
    state.mediaFilter = filter;
    mediaFilterTabsEl.querySelectorAll('.filter-pill').forEach(el => {
      el.classList.toggle('active', el === btn);
    });
    void loadPage(true);
  });

  refreshBtnEl.addEventListener('click', () => void loadPage(true));
  loadMoreBtnEl.addEventListener('click', () => void loadPage(false));

  clearFiltersBtnEl.addEventListener('click', () => {
    state.selectedPeerUid = '';
    state.keyword = '';
    state.mediaFilter = 'all';
    searchInputEl.value = '';
    mediaFilterTabsEl.querySelectorAll('.filter-pill').forEach(el => {
      el.classList.toggle('active', (el as HTMLElement).dataset.filter === 'all');
    });
    void loadPage(true);
  });

  // Lightbox interactions
  lightboxCloseBtnEl.addEventListener('click', closeLightbox);
  lightboxResetBtnEl.addEventListener('click', resetLightboxTransform);
  lightboxOpenBtnEl.addEventListener('click', () => {
    if (lightboxState.filePath) void window.anti_recall_viewer.openMediaFile(lightboxState.filePath);
  });
  lightboxRevealBtnEl.addEventListener('click', () => {
    if (lightboxState.filePath) void window.anti_recall_viewer.revealMediaFile(lightboxState.filePath);
  });

  lightboxStageEl.addEventListener('wheel', evt => {
    evt.preventDefault();
    const factor = evt.deltaY < 0 ? 1.15 : 0.87;
    lightboxState.scale = Math.min(Math.max(lightboxState.scale * factor, 0.25), 8);
    applyLightboxTransform();
  });

  lightboxStageEl.addEventListener('mousedown', evt => {
    if (evt.target === lightboxStageEl) {
      closeLightbox();
      return;
    }
    lightboxState.dragging = true;
    lightboxState.startX = evt.clientX - lightboxState.tx;
    lightboxState.startY = evt.clientY - lightboxState.ty;
    lightboxStageEl.classList.add('dragging');
  });

  window.addEventListener('mousemove', evt => {
    if (!lightboxState.dragging) return;
    lightboxState.tx = evt.clientX - lightboxState.startX;
    lightboxState.ty = evt.clientY - lightboxState.startY;
    applyLightboxTransform();
  });

  window.addEventListener('mouseup', () => {
    lightboxState.dragging = false;
    lightboxStageEl.classList.remove('dragging');
  });

  lightboxImgEl.addEventListener('dblclick', resetLightboxTransform);

  window.addEventListener('keydown', evt => {
    if (evt.key === 'Escape' && !lightboxEl.classList.contains('hidden')) {
      closeLightbox();
    }
  });
}

async function bootstrap(): Promise<void> {
  bindEvents();
  await applyAccentTheme();
  await loadPage(true);
}

void bootstrap();
