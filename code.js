// Last Visited — Figma Plugin
// Tracks page history, jumps back to the last visited page, and toggles between 2 pinned pages.

const FULL_WIDTH = 280;
const FULL_HEIGHT = 420;
const MINI_WIDTH = 210;
const MINI_HEIGHT = 48;
const MAX_HISTORY = 50;
const MAX_RECENT = 20;
const MAX_PINNED = 2;
const PREFS_KEY = 'last-visited:v1:prefs';

let storageKey = '';
let history = [];
let historyIndex = -1;
let recentPages = [];
let pinnedPages = [];
let timestamps = {};
let compactMode = false;

let isNavigating = false;
let pendingTargetPageId = null;
let completedNavId = 0;
let isReady = false;
let isPersisting = false;
let persistQueued = false;

function getPageMap() {
  const map = Object.create(null);
  const children = figma.root.children;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === 'PAGE' && !node.isPageDivider) {
      map[node.id] = node;
    }
  }
  return map;
}

function simpleHash(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function resolveStorageKey(pageMap) {
  if (figma.fileKey) {
    return 'last-visited:v1:key:' + figma.fileKey;
  }

  let docId = '';
  try {
    docId = figma.root.getPluginData('lv_file_id');
    if (!docId) {
      docId = 'doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      figma.root.setPluginData('lv_file_id', docId);
    }
  } catch (err) {
    docId = '';
  }

  if (docId) {
    return 'last-visited:v1:doc:' + docId;
  }

  const pageIds = Object.keys(pageMap).slice(0, 12).join(',');
  return 'last-visited:v1:fp:' + simpleHash((figma.root.name || 'untitled') + '|' + pageIds);
}

function pruneUnique(list, pageMap, maxLen) {
  const seen = Object.create(null);
  const result = [];
  for (let i = 0; i < list.length; i++) {
    const id = list[i];
    if (typeof id === 'string' && pageMap[id] && !seen[id]) {
      seen[id] = true;
      result.push(id);
      if (maxLen && result.length >= maxLen) {
        break;
      }
    }
  }
  return result;
}

function pruneState(existingPageMap) {
  const pageMap = existingPageMap || getPageMap();

  const nextHistory = [];
  let nextIndex = -1;
  for (let i = 0; i < history.length; i++) {
    const id = history[i];
    if (typeof id !== 'string' || !pageMap[id]) {
      continue;
    }
    if (nextHistory.length > 0 && nextHistory[nextHistory.length - 1] === id) {
      if (i <= historyIndex) {
        nextIndex = nextHistory.length - 1;
      }
      continue;
    }
    nextHistory.push(id);
    if (i <= historyIndex) {
      nextIndex = nextHistory.length - 1;
    }
  }

  history = nextHistory;
  historyIndex = history.length === 0
    ? -1
    : Math.max(0, Math.min(nextIndex, history.length - 1));

  recentPages = pruneUnique(recentPages, pageMap, MAX_RECENT);
  pinnedPages = pruneUnique(pinnedPages, pageMap, MAX_PINNED);

  const nextTimestamps = {};
  const tsKeys = Object.keys(timestamps);
  for (let i = 0; i < tsKeys.length; i++) {
    const id = tsKeys[i];
    if (pageMap[id] && typeof timestamps[id] === 'number' && !isNaN(timestamps[id])) {
      nextTimestamps[id] = timestamps[id];
    }
  }
  timestamps = nextTimestamps;

  return pageMap;
}

function touchRecent(pageId, markPreviousLeft) {
  const now = Date.now();
  if (markPreviousLeft && recentPages.length > 0 && recentPages[0] !== pageId) {
    timestamps[recentPages[0]] = now;
  }

  const filtered = recentPages.filter(function (id) { return id !== pageId; });
  filtered.unshift(pageId);
  if (filtered.length > MAX_RECENT) {
    filtered.length = MAX_RECENT;
  }
  recentPages = filtered;
  timestamps[pageId] = now;
}

function pushHistory(pageId) {
  if (historyIndex >= 0 && history[historyIndex] === pageId) {
    return;
  }
  if (historyIndex < history.length - 1) {
    history = history.slice(0, historyIndex + 1);
  }
  history.push(pageId);
  if (history.length > MAX_HISTORY) {
    history = history.slice(history.length - MAX_HISTORY);
  }
  historyIndex = history.length - 1;
}

function recordManualVisit(pageId, markPreviousLeft, pageMap) {
  const map = pruneState(pageMap);
  pushHistory(pageId);
  touchRecent(pageId, Boolean(markPreviousLeft));
  return map;
}

// Serialized persistence: writes immediately, coalescing rapid bursts into a single trailing write.
async function persistState() {
  if (!storageKey) {
    return;
  }
  if (isPersisting) {
    persistQueued = true;
    return;
  }

  isPersisting = true;
  try {
    do {
      persistQueued = false;
      await figma.clientStorage.setAsync(storageKey, {
        history: history,
        historyIndex: historyIndex,
        recentPages: recentPages,
        pinnedPages: pinnedPages,
        timestamps: timestamps
      });
    } while (persistQueued);
  } catch (err) {
    // Ignore storage errors
  } finally {
    isPersisting = false;
  }
}

async function persistPrefs() {
  try {
    await figma.clientStorage.setAsync(PREFS_KEY, { compactMode: compactMode });
  } catch (err) {
    // Ignore storage errors
  }
}

function getLastVisitedId(currentId) {
  for (let i = 0; i < recentPages.length; i++) {
    if (recentPages[i] !== currentId) {
      return recentPages[i];
    }
  }
  return null;
}

function getPinnedTargetId(currentId) {
  if (pinnedPages.length !== MAX_PINNED) {
    return null;
  }
  return currentId === pinnedPages[0] ? pinnedPages[1] : pinnedPages[0];
}

function toPageSummary(id, pageMap) {
  return id && pageMap[id] ? { id: id, name: pageMap[id].name } : null;
}

function buildStatePayload(existingPageMap) {
  const pageMap = existingPageMap || pruneState();
  const current = figma.currentPage;
  const currentId = current ? current.id : null;

  if (currentId && pageMap[currentId]) {
    if (history.length === 0 || history[historyIndex] !== currentId) {
      pushHistory(currentId);
    }
    if (recentPages.length === 0 || recentPages[0] !== currentId) {
      touchRecent(currentId, false);
    }
  }

  const backId = historyIndex > 0 ? history[historyIndex - 1] : null;
  const forwardId = historyIndex >= 0 && historyIndex < history.length - 1 ? history[historyIndex + 1] : null;

  const pinnedList = pinnedPages.map(function (id) {
    return {
      id: id,
      name: pageMap[id].name,
      isCurrent: id === currentId
    };
  });

  const recentList = [];
  for (let i = 0; i < recentPages.length; i++) {
    const id = recentPages[i];
    if (id === currentId) {
      continue;
    }
    recentList.push({
      id: id,
      name: pageMap[id].name,
      visitedAt: timestamps[id] || null,
      isPinned: pinnedPages.indexOf(id) !== -1
    });
  }

  return {
    type: 'state',
    lastNavId: completedNavId,
    compactMode: compactMode,
    currentPage: current
      ? {
          id: current.id,
          name: current.name,
          isPinned: pinnedPages.indexOf(current.id) !== -1
        }
      : null,
    lastVisited: toPageSummary(getLastVisitedId(currentId), pageMap),
    pinnedPages: pinnedList,
    pinnedTarget: toPageSummary(getPinnedTargetId(currentId), pageMap),
    backPage: toPageSummary(backId, pageMap),
    forwardPage: toPageSummary(forwardId, pageMap),
    historyPosition: historyIndex + 1,
    historyLength: history.length,
    recentPages: recentList
  };
}

function syncUI(existingPageMap) {
  figma.ui.postMessage(buildStatePayload(existingPageMap));
}

async function switchToPage(targetId, mode, existingPageMap, navId) {
  if (isNavigating || !targetId) {
    return;
  }

  const pageMap = existingPageMap || pruneState();
  const targetPage = pageMap[targetId];

  if (!targetPage) {
    figma.notify('That page no longer exists.');
    if (navId) completedNavId = navId;
    syncUI(pageMap);
    return;
  }

  if (figma.currentPage && figma.currentPage.id === targetId) {
    if (navId) completedNavId = navId;
    syncUI(pageMap);
    return;
  }

  isNavigating = true;
  pendingTargetPageId = targetId;

  let switched = false;
  try {
    await figma.setCurrentPageAsync(targetPage);

    if (figma.currentPage && figma.currentPage.id === targetId) {
      if (mode !== 'forward' && historyIndex > 0 && history[historyIndex - 1] === targetId) {
        historyIndex -= 1;
      } else if (mode !== 'back' && historyIndex < history.length - 1 && history[historyIndex + 1] === targetId) {
        historyIndex += 1;
      } else {
        pushHistory(targetId);
      }

      touchRecent(targetId, true);
      switched = true;
    }
  } catch (err) {
    figma.notify('Could not switch to page.');
  } finally {
    isNavigating = false;
    pendingTargetPageId = null;
    if (navId) completedNavId = navId;
    syncUI();
  }

  if (switched) {
    await persistState();
  }
}

async function togglePinPage(pageId) {
  if (!pageId) {
    return;
  }
  const pageMap = pruneState();
  if (!pageMap[pageId]) {
    syncUI(pageMap);
    return;
  }

  const idx = pinnedPages.indexOf(pageId);
  if (idx !== -1) {
    pinnedPages.splice(idx, 1);
  } else {
    if (pinnedPages.length >= MAX_PINNED) {
      figma.notify('Max 2 pages can be pinned. Unpin one first.');
      syncUI(pageMap);
      return;
    }
    pinnedPages.push(pageId);
  }

  syncUI(pageMap);
  await persistState();
}

figma.on('currentpagechange', function () {
  if (!isReady) {
    return;
  }
  const current = figma.currentPage;
  if (!current || (isNavigating && pendingTargetPageId === current.id)) {
    return;
  }

  const pageMap = recordManualVisit(current.id, true);
  syncUI(pageMap);
  persistState();
});

figma.ui.onmessage = async function (msg) {
  if (!isReady || !msg || !msg.type) {
    return;
  }

  if (msg.type === 'request-state') {
    syncUI();
    return;
  }

  if (msg.type === 'go-primary') {
    if (isNavigating) {
      return;
    }
    const pageMap = pruneState();
    const currentId = figma.currentPage ? figma.currentPage.id : null;
    const targetId = getPinnedTargetId(currentId) || getLastVisitedId(currentId);
    if (!targetId) {
      figma.notify('Switch to another page first to record history.');
      if (msg.navId) completedNavId = msg.navId;
      syncUI(pageMap);
      return;
    }
    await switchToPage(targetId, 'smart', pageMap, msg.navId);
    return;
  }

  if (msg.type === 'toggle-pin') {
    await togglePinPage(msg.pageId);
    return;
  }

  if (msg.type === 'go-back') {
    if (isNavigating) {
      return;
    }
    const pageMap = pruneState();
    if (historyIndex > 0) {
      await switchToPage(history[historyIndex - 1], 'back', pageMap, msg.navId);
    } else {
      if (msg.navId) completedNavId = msg.navId;
      syncUI(pageMap);
    }
    return;
  }

  if (msg.type === 'go-forward') {
    if (isNavigating) {
      return;
    }
    const pageMap = pruneState();
    if (historyIndex >= 0 && historyIndex < history.length - 1) {
      await switchToPage(history[historyIndex + 1], 'forward', pageMap, msg.navId);
    } else {
      if (msg.navId) completedNavId = msg.navId;
      syncUI(pageMap);
    }
    return;
  }

  if (msg.type === 'go-page' && msg.pageId) {
    if (isNavigating) {
      return;
    }
    await switchToPage(msg.pageId, 'smart', null, msg.navId);
    return;
  }

  if (msg.type === 'clear-history') {
    const currentId = figma.currentPage ? figma.currentPage.id : null;
    history = currentId ? [currentId] : [];
    historyIndex = currentId ? 0 : -1;
    recentPages = currentId ? [currentId] : [];
    timestamps = {};
    if (currentId) {
      timestamps[currentId] = Date.now();
    }
    syncUI();
    await persistState();
    return;
  }

  if (msg.type === 'toggle-compact') {
    compactMode = !compactMode;
    figma.ui.resize(
      compactMode ? MINI_WIDTH : FULL_WIDTH,
      compactMode ? MINI_HEIGHT : FULL_HEIGHT
    );
    syncUI();
    await persistPrefs();
    return;
  }
};

async function init() {
  try {
    const prefs = await figma.clientStorage.getAsync(PREFS_KEY);
    if (prefs && typeof prefs.compactMode === 'boolean') {
      compactMode = prefs.compactMode;
    }
  } catch (err) {
    compactMode = false;
  }

  figma.showUI(__html__, {
    width: compactMode ? MINI_WIDTH : FULL_WIDTH,
    height: compactMode ? MINI_HEIGHT : FULL_HEIGHT,
    themeColors: true
  });

  const initialPageMap = getPageMap();
  storageKey = resolveStorageKey(initialPageMap);

  try {
    const saved = await figma.clientStorage.getAsync(storageKey);
    if (saved && typeof saved === 'object') {
      if (Array.isArray(saved.history)) {
        history = saved.history;
      }
      historyIndex =
        typeof saved.historyIndex === 'number' &&
        !isNaN(saved.historyIndex) &&
        Math.floor(saved.historyIndex) === saved.historyIndex
          ? saved.historyIndex
          : history.length - 1;
      if (Array.isArray(saved.recentPages)) {
        recentPages = saved.recentPages;
      }
      if (Array.isArray(saved.pinnedPages)) {
        pinnedPages = saved.pinnedPages;
      }
      if (saved.timestamps && typeof saved.timestamps === 'object') {
        timestamps = saved.timestamps;
      }
    }
  } catch (err) {
    // Start fresh if storage cannot be read
  }

  const pageMap = figma.currentPage
    ? recordManualVisit(figma.currentPage.id, false)
    : pruneState();

  isReady = true;
  syncUI(pageMap);
  await persistState();
}

init();
