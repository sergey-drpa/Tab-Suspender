/**
 * Manual suspend bypasses whitelist/exceptions — unit tests
 *
 * Covers FEATURE_REQUESTS_ANALYSIS.md #1 ("Allow MANUAL suspend on whitelisted tabs"):
 *   - Manual single-tab suspend (popup / context menu path → parkTab directly)
 *     must NOT be blocked by whitelist, ignore list, pinned, audible, grouped,
 *     Split View or nonCmpltInput exceptions.
 *   - Auto/bulk paths (parkTabs, parkTabGroup) MUST still respect exceptions.
 *
 * Uses the REAL TabParkController implementations (parkTab, parkTabs,
 * parkTabGroup are exported to global scope by the module itself).
 */

import '../lib/Chrome';
import '../typing/global.d';

// ─── Globals setup (same pattern as TabParkController.History.test.ts) ───────

(global as any).sessionsPageUrl = 'chrome-extension://test/sessions.html';
(global as any).wizardPageUrl = 'chrome-extension://test/wizard_background.html';
(global as any).historyPageUrl = 'chrome-extension://test/history.html';
(global as any).parkUrl = 'chrome-extension://test/park.html';
(global as any).publicExtensionUrl = 'chrome-extension://test/park.html';
(global as any).trace = false;
(global as any).debug = false;
(global as any).debugScreenCache = false;
(global as any).TSSessionId = 123456;
(global as any).getScreenCache = null;

(global as any).parseUrlParam = jest.fn((url: string, param: string) => {
	try { return new URL(url).searchParams.get(param); } catch { return null; }
});

// LocalStore mock — parkTab writes parkHistory through it
(global as any).LocalStore = {
	set: jest.fn().mockResolvedValue(undefined),
	get: jest.fn().mockResolvedValue(undefined),
	remove: jest.fn().mockResolvedValue(undefined),
};
(global as any).LocalStoreKeys = {
	PARK_HISTORY: 'parkHistory',
	CLOSE_HISTORY: 'closeHistory',
};

// tabManager mock — per-test configurable exception behaviour
const mockIsExceptionTab = jest.fn().mockResolvedValue(false);
const mockMarkTabParked = jest.fn();
(global as any).tabManager = {
	isExceptionTab: mockIsExceptionTab,
	getTabInfoOrCreate: jest.fn().mockReturnValue({ lstCapUrl: null }),
	markTabParked: mockMarkTabParked,
};

// TabManager static helpers (real filtering of bulk paths uses these)
(global as any).TabManager = {
	isTabURLAllowedForPark: jest.fn().mockReturnValue(true),
	isTabParked: jest.fn().mockReturnValue(false),
};

// ScreenshotController — faithful contract: callback receives the screen-exists
// flag. We answer "screen exists" so parkTab takes the screen-exists branch,
// where tabManager.markTabParked(tab) is invoked (the no-screen branch parks
// via content-script messaging that the shared Chrome mock does not complete).
(global as any).ScreenshotController = {
	isScreenExist: jest.fn((tabId: number, _sessionId: any, cb: (v: number) => void) => cb(1)),
};

(global as any).formRestoreController = {
	collectPageState: jest.fn().mockResolvedValue({ videoTime: null }),
};

(global as any).tabCapture = { captureTab: jest.fn(), injectJS: jest.fn() };
(global as any).settings = { get: jest.fn().mockResolvedValue(50) };
(global as any).tabsMarkedForUnsuspend = [];
(global as any).TABS_MARKED_FOR_UNSUSPEND_TTL = 60000;

// chrome.tabs.remove is not in the shared Chrome.ts mock — add it (closeTab uses it)
(global as any).chrome.tabs.remove = jest.fn();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTab(overrides: Partial<chrome.tabs.Tab> = {}): chrome.tabs.Tab {
	return {
		id: 42,
		windowId: 1,
		index: 0,
		url: 'https://example.com/page?q=1',
		title: 'Example Page',
		favIconUrl: 'https://example.com/favicon.ico',
		active: false,
		pinned: false,
		discarded: false,
		autoDiscardable: true,
		audible: false,
		groupId: -1,
		status: 'complete',
		highlighted: false,
		incognito: false,
		selected: true,
		...overrides,
	} as chrome.tabs.Tab;
}

async function flush() {
	await Promise.resolve();
	await Promise.resolve();
}

// ─── Load module (real parkTab / parkTabs / parkTabGroup become global) ──────

let parkTabFn: (tab: chrome.tabs.Tab, tabId: number, options?: any) => Promise<void>;
let parkTabsFn: (requestTab?: chrome.tabs.Tab, windowId?: number) => Promise<void>;
let parkTabGroupFn: (tab: chrome.tabs.Tab) => Promise<void>;

beforeEach(() => {
	jest.resetModules();
	jest.clearAllMocks();

	(global as any).parkHistory = [];
	(global as any).closeHistory = [];

	// Default: bulk-path chrome.windows.get mock (populate:true, callback style)
	(global as any).chrome.windows.get = jest.fn().mockImplementation(
		(_windowId: number, _options: any, callback: (w: any) => void) => {
			callback({ id: 1, tabs: [makeTab()] });
		});

	require('../../modules/TabParkController');
	parkTabFn = (global as any).parkTab;
	parkTabsFn = (global as any).parkTabs;
	parkTabGroupFn = (global as any).parkTabGroup;
});

// ─────────────────────────────────────────────────────────────────────────────
// Suite A — MANUAL suspend bypasses ALL exceptions (FR #1)
// ─────────────────────────────────────────────────────────────────────────────

describe('Manual suspend (parkTab) bypasses whitelist and exceptions', () => {
	it('A1: parks a whitelisted tab — manual suspend is NOT blocked by whitelist', async () => {
		// The tab IS whitelisted: bulk path would refuse it
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 1, url: 'https://mail.google.com/u/0' });
		await parkTabFn(tab, 1);
		await flush();

		// parkTab must have proceeded: history entry written, tab marked parked
		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A2: parks an ignored (per-session ignore list) tab', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 2 });
		await parkTabFn(tab, 2);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A3: parks a PINNED tab manually', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 3, pinned: true });
		await parkTabFn(tab, 3);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A4: parks an AUDIBLE tab manually', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 4, audible: true });
		await parkTabFn(tab, 4);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A5: parks a GROUPED tab manually (regardless of ignoreSuspendGroupedTabs)', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 5, groupId: 77 });
		await parkTabFn(tab, 5);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A6: parks a tab with unsaved input (nonCmpltInput) manually', async () => {
		// Exception reason: tab holds unsubmitted form data
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 6 });
		await parkTabFn(tab, 6);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('A7: parkTab never consults tabManager.isExceptionTab at all', async () => {
		// The defining property of manual suspend: the exception check is not
		// simply "passed", it is absent from the code path entirely.
		const tab = makeTab({ id: 7 });
		await parkTabFn(tab, 7);
		await flush();

		expect(mockIsExceptionTab).not.toHaveBeenCalled();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Suite B — MANUAL suspend still respects URL-scheme rules
// ─────────────────────────────────────────────────────────────────────────────

describe('Manual suspend still respects URL rules (not exception-based)', () => {
	it('B1: chrome:// page is not parked manually (isTabURLAllowedForPark)', async () => {
		// Real static implementation
		(global as any).TabManager.isTabURLAllowedForPark.mockImplementation(
			(t: chrome.tabs.Tab) => t.url.startsWith('http'));

		const tab = makeTab({ id: 8, url: 'chrome://settings/' });
		await parkTabFn(tab, 8);
		await flush();

		expect((global as any).parkHistory.length).toBe(0);
		expect(mockMarkTabParked).not.toHaveBeenCalled();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Suite C — AUTO/BULK paths MUST still respect exceptions (contrast with A)
// ─────────────────────────────────────────────────────────────────────────────

describe('Bulk suspend (parkTabs) still respects exceptions', () => {
	it('C1: whitelisted tab is SKIPPED by parkTabs (whole-window scan)', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 10, url: 'https://mail.google.com/u/0' });
		await parkTabsFn(); // no args → scan all windows (mock returns our tab)
		await flush();

		expect((global as any).parkHistory.length).toBe(0);
		expect(mockMarkTabParked).not.toHaveBeenCalled();
	});

	it('C2: non-exception tab IS parked by parkTabs (whole-window scan)', async () => {
		mockIsExceptionTab.mockResolvedValue(false);

		// parkTabs(requestTab?, windowId?) with no args scans ALL windows —
		// the shared mock chrome.windows.getAll returns one window with our tab.
		await parkTabsFn();
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});
});

describe('Group suspend (parkTabGroup) still respects exceptions', () => {
	it('C3: whitelisted tab in group is SKIPPED by parkTabGroup', async () => {
		mockIsExceptionTab.mockResolvedValue(true);

		const tab = makeTab({ id: 12, groupId: 77 });
		// parkTabGroup uses chrome.windows.get(tab.windowId, {populate:true}, cb)
		(global as any).chrome.windows.get = jest.fn().mockImplementation(
			(_windowId: number, _options: any, callback: (w: any) => void) => {
				callback({ id: 1, tabs: [tab] });
			});

		await parkTabGroupFn(tab);
		await flush();

		expect((global as any).parkHistory.length).toBe(0);
		expect(mockMarkTabParked).not.toHaveBeenCalled();
	});

	it('C4: non-exception grouped tab IS parked by parkTabGroup', async () => {
		mockIsExceptionTab.mockResolvedValue(false);

		const tab = makeTab({ id: 13, groupId: 77 });
		(global as any).chrome.windows.get = jest.fn().mockImplementation(
			(_windowId: number, _options: any, callback: (w: any) => void) => {
				callback({ id: 1, tabs: [tab] });
			});

		await parkTabGroupFn(tab);
		await flush();

		expect((global as any).parkHistory.length).toBe(1);
		expect(mockMarkTabParked).toHaveBeenCalled();
	});

	it('C5: parkTabGroup refuses a tab outside any group (groupId=-1)', async () => {
		const tab = makeTab({ id: 14, groupId: -1 });

		await parkTabGroupFn(tab);
		await flush();

		expect((global as any).parkHistory.length).toBe(0);
		expect(mockMarkTabParked).not.toHaveBeenCalled();
	});
});
