/**
 * TabObserver — Favicon Retry Unit Tests
 *
 * Covers TEST_CASES.md section 4:
 *   4.9 — Favicon retry (up to 2 times with 100 ms delay) when favIconUrl is
 *          empty on a parked (suspended) tab
 *
 * TabObserver only decides WHICH tabs need a refresh and counts the retries; the
 * reload itself is throttled by ParkTabRefreshQueue (see ParkTabRefreshQueue.test.ts).
 */

import '../lib/Chrome';
import '../typing/global.d';

const PARK_URL   = 'chrome-extension://test/park.html';
const PARKED_URL = `${PARK_URL}?tabId=42&url=https%3A%2F%2Fexample.com&sessionId=123456`;

// ─── Globals ─────────────────────────────────────────────────────────────────

(global as any).sessionsPageUrl      = 'chrome-extension://test/sessions.html';
(global as any).wizardPageUrl        = 'chrome-extension://test/wizard_background.html';
(global as any).historyPageUrl       = 'chrome-extension://test/history.html';
(global as any).parkUrl              = PARK_URL;
(global as any).publicExtensionUrl   = PARK_URL;
(global as any).trace                = false;
(global as any).debug                = false;
(global as any).debugTabsInfo        = false;
(global as any).debugScreenCache     = false;
(global as any).TSSessionId          = 123456;
(global as any).getScreenCache       = null;
(global as any).pauseTics            = 0;
(global as any).pauseTicsStartedFrom = 0;
(global as any).isCharging           = false;
(global as any).batteryLevel         = 1.0;

(global as any).parseUrlParam = jest.fn((url: string, param: string) => {
  try { return new URL(url).searchParams.get(param); } catch { return null; }
});
(global as any).extractHostname = jest.fn((url: string) => {
  try { return new URL(url).hostname; } catch { return ''; }
});

(global as any).discardTab              = jest.fn();
(global as any).markForUnsuspend        = jest.fn();
(global as any).isTabMarkedForUnsuspend = jest.fn().mockReturnValue(false);
(global as any).closeTab                = jest.fn();
(global as any).parkTab                 = jest.fn().mockResolvedValue(undefined);

// Per-test settings overrides
let settingsOverrides: Record<string, any> = {};

(global as any).settings = {
  get: jest.fn((key: string) => {
    const defaults: Record<string, any> = {
      active: true,
      timeout: 30,
      pinned: false,
      isCloseTabsOn: false,
      limitOfOpenedTabs: 20,
      closeTimeout: 3600,
      ignoreAudible: false,
      animateTabIconSuspendTimeout: false,
      autoSuspendOnlyOnBatteryOnly: false,
      // Discard off by default in favicon tests so it doesn't interfere
      discardTabAfterSuspendWithTimeout: false,
      discardTimeoutFactor: 1,
      enableSuspendOnlyIfBattLvlLessValue: false,
      battLvlLessValue: 50,
      adaptiveSuspendTimeout: false,
      ignoreCloseGroupedTabs: false,
      ignoreSuspendGroupedTabs: false,
    };
    const value = key in settingsOverrides ? settingsOverrides[key]
                : key in defaults           ? defaults[key]
                : false;
    return Promise.resolve(value);
  }),
};

(global as any).whiteList  = { isURIException: jest.fn().mockReturnValue(false) };
(global as any).ignoreList = { isTabInIgnoreTabList: jest.fn().mockReturnValue(false) };
(global as any).tabCapture = { captureTab: jest.fn(), injectJS: jest.fn() };
(global as any).ContextMenuController = { menuIdMap: {} };
(global as any).ScreenshotController  = { getScreen: jest.fn() };

const BrowserActionControl = jest.fn().mockImplementation(() => ({
  updateStatus: jest.fn(),
  synchronizeActiveTabs: jest.fn(),
}));
const HistoryOpenerController = jest.fn().mockImplementation(() => ({
  onNewTab: jest.fn(), onTabUpdate: jest.fn(), onRemoveTab: jest.fn(),
  collectInitialTabState: jest.fn(),
}));
(global as any).BrowserActionControl    = BrowserActionControl;
(global as any).HistoryOpenerController = HistoryOpenerController;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeParkedTab(overrides: Partial<chrome.tabs.Tab> = {}): chrome.tabs.Tab {
  return {
    id: 42,
    url: PARKED_URL,
    title: 'Parked Tab',
    active: false,
    audible: false,
    status: 'complete',
    windowId: 1,
    index: 0,
    pinned: false,
    groupId: -1,
    discarded: false,
    // Default: empty favIconUrl (the triggering condition)
    favIconUrl: '',
    highlighted: false,
    incognito: false,
    selected: false,
    autoDiscardable: true,
    ...overrides,
  } as chrome.tabs.Tab;
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('TabObserver — Favicon Retry for Parked Tabs', () => {
  let tabManager:       any;
  let tabObserver:      any;
  let TabObserverClass: any;
  let TabManagerClass:  any;

  let currentTab: chrome.tabs.Tab;
  let addToQueue:       jest.Mock;

  async function runTicks(n: number) {
    for (let i = 0; i < n; i++) {
      await tabObserver.tick();
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();

    // Spy on Date.now BEFORE enabling fake timers (useFakeTimers replaces Date.now
    // with its own implementation, making the spy's mockReturnValue ineffective).
    // Instead we just use the real Date.now value — exact timestamp is irrelevant
    // for favicon-retry tests, which only care about tick counts and setTimeout calls.

    jest.useFakeTimers();

    settingsOverrides = {};
    (global as any).discardTab              = jest.fn();
    (global as any).isTabMarkedForUnsuspend = jest.fn().mockReturnValue(false);
    (global as any).parkTab                 = jest.fn().mockResolvedValue(undefined);
    (global as any).pauseTics               = 0;
    (global as any).pauseTicsStartedFrom    = 0;

    const { TabInfo } = require('../../modules/model/TabInfo');
    (global as any).TabInfo = TabInfo;

    const { TabManager } = require('../../modules/TabManager');
    (global as any).TabManager = TabManagerClass = TabManager;

    require('../../modules/TabObserver');
    TabObserverClass = (global as any).TabObserver;

    tabManager = new TabManagerClass();

    addToQueue = jest.fn().mockReturnValue(true);
    (global as any).ParkTabRefreshQueue = { add: addToQueue };

    currentTab = makeParkedTab({ favIconUrl: '' });
    setWindowTab(currentTab);
    tabObserver = new TabObserverClass(tabManager);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.1 — Empty favIconUrl triggers reload after setTimeout
  // ══════════════════════════════════════════════════════════════════════════
  describe('4.9.1 — Empty favIconUrl triggers ParkTabRefreshQueue.add', () => {

    it('calls ParkTabRefreshQueue.add after tick when favIconUrl is empty string', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(1);

      expect(addToQueue).toHaveBeenCalledWith(currentTab.id);
    });

    it('calls ParkTabRefreshQueue.add after tick when favIconUrl is null/undefined', async () => {
      currentTab = makeParkedTab({ favIconUrl: undefined });
      setWindowTab(currentTab);

      await runTicks(1);

      expect(addToQueue).toHaveBeenCalledWith(currentTab.id);
    });

    it('calls ParkTabRefreshQueue.add with the correct tab id', async () => {
      const TAB_ID = 77;
      const parkedUrl = `${PARK_URL}?tabId=${TAB_ID}&url=https%3A%2F%2Fexample.com&sessionId=123456`;
      currentTab = makeParkedTab({ id: TAB_ID, url: parkedUrl, favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(1);

      expect(addToQueue).toHaveBeenCalledWith(TAB_ID);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.2 — Non-empty favIconUrl does NOT trigger reload
  // ══════════════════════════════════════════════════════════════════════════
  describe('4.9.2 — Non-empty favIconUrl does NOT trigger reload', () => {

    it('does NOT call ParkTabRefreshQueue.add when favIconUrl is a valid URL', async () => {
      currentTab = makeParkedTab({ favIconUrl: 'https://example.com/favicon.ico' });
      setWindowTab(currentTab);

      await runTicks(3);

      expect(addToQueue).not.toHaveBeenCalled();
    });

    it('does NOT call ParkTabRefreshQueue.add when favIconUrl is a data URI', async () => {
      currentTab = makeParkedTab({ favIconUrl: 'data:image/png;base64,abc123' });
      setWindowTab(currentTab);

      await runTicks(3);

      expect(addToQueue).not.toHaveBeenCalled();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.3 — refreshIconRetries cap at 2
  // ══════════════════════════════════════════════════════════════════════════
  describe('4.9.3 — Retry cap: at most 2 reloads total (refreshIconRetries < 2)', () => {

    it('calls ParkTabRefreshQueue.add at most 2 times across multiple ticks', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      // 3 ticks with empty favIconUrl — guard refreshIconRetries < 2 caps at 2 calls
      await runTicks(3);

      expect(addToQueue).toHaveBeenCalledTimes(2);
    });

    it('does NOT call ParkTabRefreshQueue.add on the 3rd tick once retry cap is reached', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(2);
      expect(addToQueue).toHaveBeenCalledTimes(2);

      addToQueue.mockClear();

      // 3rd and beyond ticks must not trigger another reload
      await runTicks(2);

      expect(addToQueue).not.toHaveBeenCalled();
    });

    it('calls ParkTabRefreshQueue.add exactly once on the first tick with empty icon', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(1);

      expect(addToQueue).toHaveBeenCalledTimes(1);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.4 — refreshIconRetries counter increments correctly
  // ══════════════════════════════════════════════════════════════════════════
  describe('4.9.4 — refreshIconRetries counter is incremented correctly', () => {

    it('refreshIconRetries is 1 after the first tick with empty favIconUrl', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(1);

      const tabInfo = tabManager.getTabInfoById(currentTab.id);
      expect(tabInfo?.refreshIconRetries).toBe(1);
    });

    it('refreshIconRetries is 2 after two ticks with empty favIconUrl', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(2);

      const tabInfo = tabManager.getTabInfoById(currentTab.id);
      expect(tabInfo?.refreshIconRetries).toBe(2);
    });

    it('refreshIconRetries does NOT exceed 2 even after many ticks', async () => {
      currentTab = makeParkedTab({ favIconUrl: '' });
      setWindowTab(currentTab);

      await runTicks(10);

      const tabInfo = tabManager.getTabInfoById(currentTab.id);
      expect(tabInfo?.refreshIconRetries).toBe(2);
    });

    it('refreshIconRetries is 0 for a parked tab with a valid favIconUrl', async () => {
      currentTab = makeParkedTab({ favIconUrl: 'https://example.com/favicon.ico' });
      setWindowTab(currentTab);

      await runTicks(3);

      const tabInfo = tabManager.getTabInfoById(currentTab.id);
      // No empty icon → no retry → counter stays 0
      expect(tabInfo?.refreshIconRetries).toBe(0);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.5 — A tab still waiting in the queue does not use up its retries
  // ══════════════════════════════════════════════════════════════════════════
  it('4.9.5 — does not count a retry when the tab is already queued', async () => {
    addToQueue.mockReturnValueOnce(true).mockReturnValue(false);

    await runTicks(5);

    expect(tabManager.getTabInfoById(currentTab.id)?.refreshIconRetries).toBe(1);
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4.9.6 — Favicon retry only fires for parked tabs (park URL prefix check)
  // ══════════════════════════════════════════════════════════════════════════
  describe('4.9.6 — Favicon retry only applies to parked tabs', () => {

    it('does NOT call ParkTabRefreshQueue.add for a non-parked tab with empty favIconUrl', async () => {
      const normalTab = {
        id: 55,
        url: 'https://example.com',   // Not a park URL
        title: 'Normal Tab',
        active: false,
        audible: false,
        status: 'complete',
        windowId: 1,
        index: 0,
        pinned: false,
        groupId: -1,
        discarded: false,
        favIconUrl: '',               // Empty favicon
        highlighted: false,
        incognito: false,
        selected: false,
        autoDiscardable: true,
      } as chrome.tabs.Tab;

      setWindowTab(normalTab);

      await runTicks(3);

      expect(addToQueue).not.toHaveBeenCalled();
    });
  });
});
