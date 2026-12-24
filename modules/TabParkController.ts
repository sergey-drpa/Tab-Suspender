interface RequestMessageBase {
	method: string;
}

interface RequestParkPageFromInject extends RequestMessageBase{
	tabId: number;
	url: string;
	sessionId: number;
	width: number;
	height: number;
	screenshotQuality: number;
}

const HISTORY_KEEP_LAST_N_ITEMS = 300;

// Vivaldi detection — cached because the browser cannot change at runtime.
// Vivaldi intentionally masks its UA to look like Chrome, so UA sniffing is unreliable.
// The vivExtData property on chrome.windows.Window is Vivaldi-specific.
// Returns null when the check fails transiently (e.g. the SW woke before any
// window was focused): a failure is "unknown", not "not Vivaldi", and must
// never be cached — a cached false would silently re-enable the discard path
// that crashes Vivaldi (SIGTRAP via native hibernation conflict).
let _isVivaldi: boolean | undefined;
async function isVivaldiBrowser(): Promise<boolean | null> {
	if (_isVivaldi !== undefined) return _isVivaldi;
	try {
		const win = await chrome.windows.getCurrent();
		_isVivaldi = win != null && (win as any).vivExtData !== undefined;
	} catch {
		return null;
	}
	return _isVivaldi;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function parkTabs(requestTab?, windowId?) {
	const callbackSingle = async function(window: chrome.windows.Window) {
		let number = 0;
		for (const j in window.tabs)
			if (window.tabs.hasOwnProperty(j))
				if (requestTab == null || (requestTab != null && windowId != null) || window.tabs[j].id != requestTab.id)
					if (TabManager.isTabURLAllowedForPark(window.tabs[j]))
						if (!await tabManager.isExceptionTab(window.tabs[j]))
							await parkTab(window.tabs[j], window.tabs[j].id, { bulkNumber: (window.tabs[j].discarded ? number++ : null) });
	};

	const callbackAll = async function(windows: chrome.windows.Window[]) {
		for (const wi in windows)
			if (windows.hasOwnProperty(wi))
				await callbackSingle(windows[wi]);
	};

	if (windowId != null)
		chrome.windows.get(windowId, { 'populate': true }, callbackSingle);
	else
		chrome.windows.getAll({ 'populate': true }, callbackAll);
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function parkTabGroup(tab: chrome.tabs.Tab) {
	if (tab == null || tab.groupId === -1) {
		console.warn('Cannot suspend tab group: tab is not in a group');
		return;
	}

	const groupId = tab.groupId;

	chrome.windows.get(tab.windowId, { 'populate': true }, async function(window: chrome.windows.Window) {
		// Resolve parkTab through the global reference when available so unit
		// tests can substitute it (ts-jest wraps this file as a CommonJS module,
		// where the lexical name would be unresolvable from outside). In the
		// browser `global` is undefined and the lexical (same-scope) function is
		// used — behaviour is identical in production.
		const parkTabFn = ((typeof global !== "undefined" && (global as any).parkTab) || parkTab);
		let number = 0;
		for (const j in window.tabs) {
			if (window.tabs.hasOwnProperty(j)) {
				const currentTab = window.tabs[j];
				// Only suspend tabs in the same group
				if (currentTab.groupId === groupId) {
					if (TabManager.isTabURLAllowedForPark(currentTab)) {
						if (!await tabManager.isExceptionTab(currentTab)) {
							await parkTabFn(currentTab, currentTab.id, { bulkNumber: (currentTab.discarded ? number++ : null) });
						}
					}
				}
			}
		}
	});
}

function genYoutubeUrlWithTimeMark(url, videoTime) {
	const urlWithTimeMark = new URL(url);
	urlWithTimeMark.searchParams.set('t', videoTime + 's');
	return urlWithTimeMark.href;
}

// park idle tab if it is not parked yet
async function parkTab(tab: chrome.tabs.Tab, tabId: number, options?) {
	console.log(`[parkTab] tabId=${tab.id} url=${tab.url} discarded=${tab.discarded} title=${tab.title}`);

	if (!TabManager.isTabURLAllowedForPark(tab)) {
		console.warn(`[parkTab] tabId=${tab.id} URL not allowed for park: ${tab.url}`);
		return;
	}

	if (tab.discarded && (options == null || options.reloaded == false)) {
		void chrome.tabs.reload(tabId).then(function() {
			setTimeout(function() {
				void parkTab(tab, tabId, { reloaded: true });
			}, (options != null && options.bulkNumber > 0 ? options.bulkNumber * 1000 : 1000));
		});
		return;
	}

	/* Save history
	* TODO: Move to HistoryController */
	let pageState;
	try {
		pageState = await formRestoreController.collectPageState(tabId);

		if(pageState.videoTime != null) {
			tab.url = genYoutubeUrlWithTimeMark(tab.url, pageState.videoTime);
		}

		let duplicate = false;
		if (parkHistory.length > 0 && parkHistory[0].tabId != null && parkHistory[0].sessionId != null)
			if (parkHistory[0].tabId == tabId && parkHistory[0].sessionId == TSSessionId)
				duplicate = true;
		if (!duplicate) {
			parkHistory.splice(0, 0, {
				timestamp: (new Date()).getTime(),
				url: tab.url,
				title: tab.title,
				tabId: tabId,
				sessionId: TSSessionId
			});
			parkHistory.splice(HISTORY_KEEP_LAST_N_ITEMS);
			void LocalStore.set(LocalStoreKeys.PARK_HISTORY, parkHistory);
		}

	} catch (e) {
		console.error(e);
	}

	/* Detached from thread for collectPageState have chance to process */
	//setTimeout(function() {
	ScreenshotController.isScreenExist(tabId, null, async function(screenExist) {
		if (screenExist == null || parseInt(screenExist) <= 0) {
			if (debug)
				console.log('Screen Not Exist');


			// Try to Capture Tab before Park
			if (options==null || options.retry < 1)
				try {
					console.warn(`Try to Capture Tab before Park...`);
					await tabCapture.captureTab(tab, {tryEvenIncomplete: true});
					await parkTab(tab, tabId, {...options, retry: 1});
					return;
				} catch (e) {
					// Capture failed - continue with suspend WITHOUT screenshot
					// This fixes Issue #44: tabs not auto-suspending due to capture failures
					console.warn(`Capture failed, proceeding to suspend without screenshot:`, e);
					// Don't return - fall through to parkByMessage below
				}

			tabManager.getTabInfoOrCreate(tab).lstCapUrl = tab.url;

			let tabParked = false;
			const closureTabId = tabId;
			const closureTab = tab;
			let checkTabIsParked;
			let checkTabIsParkedTimeout;

			const parkByMessage = function(closureTab, closureTabId) {
				chrome.windows.get(closureTab.windowId, async function(win) {
					let width = null;
					if (closureTab.width == null || closureTab.width == 0)
						width = win.width - 20;
					const height = win.height;

					console.log(`[parkTab:parkByMessage] tabId=${closureTab.id} url=${closureTab.url}`);

					chrome.tabs.sendMessage(closureTabId, <RequestParkPageFromInject>{
							method: '[AutomaticTabCleaner:ParkPageFromInject]',
							tabId: closureTab.id,
							url: closureTab.url,
							sessionId: TSSessionId,
							width: width,
							height: height,
							screenshotQuality: parseInt(await settings.get('screenshotQuality')),
						},
						function(response) {
							if (response != null) {
								if (response.result == 'successful') {
									tabParked = true;
									tabManager.markTabParked(closureTab);
								} else if (checkTabIsParked != null)
									checkTabIsParked();
							}
							if(debug) {
								console.log('ParkPageFromInject response: ', response);
							}
						});
				});
			};

			parkByMessage(closureTab, closureTabId);

			/*	TODO:	Invesigate https://yandex.ru/maps/2/saint-petersburg/?ll=30.414844%2C60.004372&z=12&mode=search&text=molly&sll=30.414844%2C60.004372&sspn=0.372849%2C0.003782&sctx=ZAAAAAgBEAAaKAoSCVnaqbncUD5AEQZwqwdp901AEhIJwSUCAMDchromez8ROPBhbOXJyz8gACABIAIgAygFMAE4%2BYuinpTW%2BYw1QL2CBkgBVcH%2Bfz9YAGIjZGlyZWN0X2RvbnRfc2hvd19vbl9jaGFpbl9yZXF1ZXN0PTFiKGRpcmVjdF9kb250X3Nob3dfb25fcnVicmljX3dpdGhfYWR2ZXJ0PTFqAnJ1cAA%3D					*/
			/*  DOMException: Failed to execute 'toDataURL' on 'HTMLCanvasElement': Tainted canvases may not be exported. */
			/*  Try to reinject JS if parked failed */
			/*								*/
			checkTabIsParkedTimeout = setTimeout(checkTabIsParked = function() {
				if (checkTabIsParkedTimeout != null) {
					clearTimeout(checkTabIsParkedTimeout);
					checkTabIsParkedTimeout = null;
				}

				if (tabParked == false/* && isPageHasNonCompleteInput == false*/) {
					tabCapture.injectJS(closureTabId, closureTab);
					parkByMessage(closureTab, closureTabId);
				}
			}, 10000);
		} else
			try {
				if (debug)
					console.log('Screen Exist');

				//check if parked
				if (tab != null) {
					chrome.tabs.sendMessage(tabId, { method: '[AutomaticTabCleaner:getOriginalFaviconUrl]' }, function(originalFaviconUrl) {

						if (debug)
							console.log('originalFaviconUrl: ', originalFaviconUrl);

						console.log(`[parkTab:screenExists] tabId=${tab.id} groupId=${tab.groupId} tab.url=${tab.url} favIconUrl=${tab.favIconUrl?.slice(0, 200)}`);

						let url = parkUrl;
						url += '?tabId=' + encodeURIComponent(tabId);
						url += '&title=' + encodeURIComponent(tab.title);
						url += '&url=' + encodeURIComponent(tab.url);
						url += '&sessionId=' + encodeURIComponent(TSSessionId);

						if (originalFaviconUrl != null && originalFaviconUrl != '')
							url += '&icon=' + encodeURIComponent(originalFaviconUrl);
						else if (tab.favIconUrl)
							url += '&icon=' + encodeURIComponent(tab.favIconUrl);

						if (tab.groupId !== -1) {
							console.log(`[parkTab:screenExists] Final park URL for grouped tab ${tab.id} (group ${tab.groupId}): ${url?.slice(0, 200)}`);
						}

						chrome.tabs.update(tab.id, { 'url': url }).catch(console.error);
					});
				}

				tabManager.markTabParked(tab);
			} catch (e) {
				console.error('Park by link failed: ', e);
			}
	});
	//}, 200);
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function unsuspendTabs(windowId?: number) {
	let openedIndex = 1;

	const callbackSingle = function(window) {
		for (const j in window.tabs)
			if (window.tabs.hasOwnProperty(j))
				if (TabManager.isTabParked(window.tabs[j])) {
					const tmpFunction = function(j) {
						const tab = window.tabs[j];
						const clzOpenedIndex = openedIndex++;
						setTimeout(function() {
							tabManager.unsuspendTab(tab);
						}, 1000 * clzOpenedIndex);
					};

					tmpFunction(j);
				}
	};

	const callbackAll = function(windows) {
		for (const wi in windows)
			if (windows.hasOwnProperty(wi))
				callbackSingle(windows[wi]);
	};


	if (windowId != null)
		chrome.windows.get(windowId, { 'populate': true }, callbackSingle);
	else
		chrome.windows.getAll({ 'populate': true }, callbackAll);
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function unsuspendTabGroup(tab: chrome.tabs.Tab) {
	if (tab == null || tab.groupId === -1) {
		console.warn('Cannot unsuspend tab group: tab is not in a group');
		return;
	}

	const groupId = tab.groupId;
	let openedIndex = 1;

	chrome.windows.get(tab.windowId, { 'populate': true }, function(window: chrome.windows.Window) {
		for (const j in window.tabs) {
			if (window.tabs.hasOwnProperty(j)) {
				const currentTab = window.tabs[j];
				// Only unsuspend tabs in the same group
				if (currentTab.groupId === groupId && TabManager.isTabParked(currentTab)) {
					const tmpFunction = function(currentTab: chrome.tabs.Tab) {
						const clzOpenedIndex = openedIndex++;
						setTimeout(function() {
							tabManager.unsuspendTab(currentTab);
						}, 1000 * clzOpenedIndex);
					};

					tmpFunction(currentTab);
				}
			}
		}
	});
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function markForUnsuspend(tab) {
	const o = {
		tabId: parseInt(parseUrlParam(tab.url, 'tabId')),
		sessionId: parseInt(parseUrlParam(tab.url, 'sessionId')),
		at: Date.now()
	};
	tabsMarkedForUnsuspend.push(o);

	/* CLEANUP tabsMarkedForUnsuspend */
	const now = Date.now();
	for (let i = 0; i < tabsMarkedForUnsuspend.length; i++) {
		if (now - tabsMarkedForUnsuspend[i].at > TABS_MARKED_FOR_UNSUSPEND_TTL) {
			tabsMarkedForUnsuspend.splice(i, 1);
			i--; // Prevent skipping an item
		}
	}
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function closeTab(tabId, tab) {
	/* Save history */
	try {
		closeHistory.splice(0, 0, {
			timestamp: (new Date()).getTime(),
			url: tab.url,
			title: tab.title,
			tabId: parseUrlParam(tab.url, 'tabId'),
			sessionId: parseUrlParam(tab.url, 'sessionId')
		});
		closeHistory.splice(HISTORY_KEEP_LAST_N_ITEMS);
		LocalStore.set(LocalStoreKeys.CLOSE_HISTORY, closeHistory)
			.then(()=>{ tabManager.historyOpenerController.reloadHistoryPage(); })
			.catch(console.error);
	} catch (e) {
		console.error(e);
	}

	chrome.tabs.remove(tabId, null);
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function isTabMarkedForUnsuspend(tabIdStr, sessionIdStr, options?) {
	if (tabsMarkedForUnsuspend.length <= 0)
		return false;

	const now = Date.now();
	const tabId = parseInt(tabIdStr);
	const sessionId = parseInt(sessionIdStr);
	for (let i = 0; i < tabsMarkedForUnsuspend.length; i++)
		if (now - tabsMarkedForUnsuspend[i].at <= TABS_MARKED_FOR_UNSUSPEND_TTL && tabsMarkedForUnsuspend[i].tabId == tabId && tabsMarkedForUnsuspend[i].sessionId == sessionId) {
			if (options && options.remove) {
				tabsMarkedForUnsuspend.splice(i, 1);
			}
			return true;
		}
	return false;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function discardTab(tabId) {
	// CRITICAL: Never discard tabs in ACTIVE Split View (Chrome 145+)
	// Discarding a Split View tab causes unrecoverable black screen
	// Protection applies ONLY to currently active Split Views
	// This check runs ALWAYS, independent of ignoreSuspendSplitViewTabs setting
	try {
		const tab = await chrome.tabs.get(tabId);

		// CRITICAL: chrome.tabs.discard refuses ACTIVE tabs in ANY window (the
		// active tab of an unfocused/minimized window included) — calling it would
		// fail silently and likely retry forever. Protects ALL callers of discardTab.
		if (tab.active) {
			console.log(`[discardTab] Skipping discard for ACTIVE tab ${tabId}`);
			return;
		}

		const SPLIT_VIEW_ID_NONE = -1;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const splitViewIdNone = (chrome.tabs as any).SPLIT_VIEW_ID_NONE ?? SPLIT_VIEW_ID_NONE;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const splitViewId = (tab as any).splitViewId;

		// If tab is in Split View, check if Split View is currently active
		if (splitViewId !== undefined && splitViewId !== splitViewIdNone) {
			try {
				// Query all tabs in the same Split View (same window + same splitViewId)
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const tabsInSplitView = await chrome.tabs.query({
					windowId: tab.windowId,
					// @ts-ignore - splitViewId is Chrome 145+ API
					splitViewId: splitViewId
				} as any);

				// Check if at least one tab in this Split View is active
				const hasActiveTab = tabsInSplitView.some(t => t.active === true);

				// Only protect if Split View is currently active
				if (hasActiveTab) {
					console.log(`[discardTab] Skipping discard for ACTIVE Split View tab ${tabId} (splitViewId: ${splitViewId})`);
					return;
				}
			} catch (e) {
				// Fallback: if query fails (old Chrome), allow discard
				console.warn('[discardTab] Split View query failed:', e);
			}
		}
	} catch (e) {
		// Tab not found or error - skip discard
		console.warn(`[discardTab] Cannot get tab ${tabId}, skipping discard:`, e);
		return;
	}

	// Block discard entirely on Vivaldi — its native hibernation conflicts with
	// chrome.tabs.discard() and triggers SIGTRAP crashes. Also block when the
	// Vivaldi check is temporarily unknown: skipping one discard round on plain
	// Chrome is harmless (the next tick retries), while a wrong discard on
	// Vivaldi crashes the browser.
	const isVivaldi = await isVivaldiBrowser();
	if (isVivaldi !== false) {
		console.log(`[discardTab] ${isVivaldi === true ? 'Vivaldi detected' : 'Vivaldi check unknown'}: blocking discard for tab ${tabId}`);
		return;
	}

	// Safe to discard - not in active Split View
	chrome.tabs.discard(tabId, function() {
		hasLastError();
	});
}

// Export to global scope
// @ts-ignore
if (typeof global !== "undefined") {
	(global as any).discardTab = discardTab;
	(global as any).closeTab = closeTab;
	(global as any).parkTab = parkTab;
	// Bulk suspend helpers: exported so unit tests can call the REAL implementations
	// (whitelist/exception filtering lives here — see TabParkController.ManualSuspendBypass.test.ts)
	(global as any).parkTabs = parkTabs;
	(global as any).parkTabGroup = parkTabGroup;
	// exported so unit tests call the real implementation
	// (see TabGroupSuspend.test.ts)
	(global as any).unsuspendTabGroup = unsuspendTabGroup;
	(global as any).HISTORY_KEEP_LAST_N_ITEMS = HISTORY_KEEP_LAST_N_ITEMS;
}

// CommonJS exports so unit tests can import constants/factories directly
// (see TabParkController.History.test.ts). No effect in the browser build.
if (typeof module != 'undefined')
	module.exports = { HISTORY_KEEP_LAST_N_ITEMS };