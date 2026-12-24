const sessionsPageUrl = chrome.runtime.getURL('sessions.html');
const wizardPageUrl = chrome.runtime.getURL('wizard_background.html');

interface IntOptions {
	reloadSettings: boolean;
}
interface CaptureTabOptions {
	checkActiveTabNotChanged: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
class TabManager {

	private tabInfos: { [key: string]: TabInfo } = {};
	private TAB_INFO_CLEANUP_TTL_MS = 60 * 60 * 24 * 1000; /* 24 Hours */
	private COMMON_LOOP_PERIOD_MS = 10000; /* 10 Sec */
	public readonly historyOpenerController = new HistoryOpenerController();
	private commonInterval: number;

	/* For puppeteer tests only */
	public setTabInfoCleanupTtlMs(ttlMs: number) {
		this.TAB_INFO_CLEANUP_TTL_MS = ttlMs;
	}
	/* For puppeteer tests only */
	public setCommonLoopPeriodMs(commonLoopPeriodMs: number) {
		this.COMMON_LOOP_PERIOD_MS = commonLoopPeriodMs;
		this.startCommonLoop(); // Restart Common Loop
	}
	/* For puppeteer tests only */
	public getTabInfosCopy(): TabInfo[] {
		return JSON.parse(JSON.stringify(this.tabInfos));
	}

	async compress(str: string, encoding = 'gzip' as CompressionFormat): Promise<ArrayBuffer> {
		const byteArray = new TextEncoder().encode(str);
		const cs = new CompressionStream(encoding);
		const writer = cs.writable.getWriter();
		void writer.write(byteArray);
		void writer.close();
		return new Response(cs.readable).arrayBuffer();
	}

	async decompress(byteArray: ArrayBuffer, encoding = 'gzip' as CompressionFormat): Promise<string> {
		const cs = new DecompressionStream(encoding)
		const writer = cs.writable.getWriter()
		void writer.write(byteArray)
		void writer.close()
		const arrayBuffer = await new Response(cs.readable).arrayBuffer()
		return new TextDecoder().decode(arrayBuffer)
	}

	arrayBufferToBase64( buffer: ArrayBuffer ): string {
		const bytes = new Uint8Array( buffer );
		const len = bytes.byteLength;

		// For small buffers, use the simple approach
		if (len <= 8192) {
			return btoa(String.fromCharCode.apply(null, Array.from(bytes)));
		}

		// For larger buffers, use chunked processing to avoid call stack limits
		const chunkSize = 8192;
		let binary = '';

		for (let i = 0; i < len; i += chunkSize) {
			const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
			binary += String.fromCharCode.apply(null, Array.from(chunk));
		}

		return btoa(binary);
	}

	base64ToArrayBuffer(base64: string): ArrayBuffer {
		const binaryString = atob(base64);
		const len = binaryString.length;
		const bytes = new Uint8Array(len);

		// For small strings, use the simple approach
		if (len <= 8192) {
			for (let i = 0; i < len; i++) {
				bytes[i] = binaryString.charCodeAt(i);
			}
		} else {
			// For larger strings, use chunked processing for better performance
			const chunkSize = 8192;
			for (let i = 0; i < len; i += chunkSize) {
				const end = Math.min(i + chunkSize, len);
				for (let j = i; j < end; j++) {
					bytes[j] = binaryString.charCodeAt(j);
				}
			}
		}

		return bytes.buffer;
	}

	async storeTabInfos() {
		try {
			const tabInfosJson = JSON.stringify(this.tabInfos);
			const tabInfosByteArray = await this.compress(tabInfosJson);
			const tabInfosCompressedBase64 = this.arrayBufferToBase64(tabInfosByteArray);
			await chrome.storage.local.set({ [this.TAB_INFOS_KEY]: tabInfosCompressedBase64 });
		} catch (e) {
			console.error(`storeTabInfos() failed`, e);
		}
	}

	private loadTabInfos() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;
		chrome.storage.local.get(this.TAB_INFOS_KEY).then(async (result) => {
			const loadedITabInfosCompressedBase64: string  = result[self.TAB_INFOS_KEY];

			if (loadedITabInfosCompressedBase64 != null && loadedITabInfosCompressedBase64.trim().length > 0) {
				const iTabInfosCompressedArrayBuffer = this.base64ToArrayBuffer(loadedITabInfosCompressedBase64);
				const iTabInfosJson = await this.decompress(iTabInfosCompressedArrayBuffer);
				const loadedITabInfos: { [key: number]: ITabInfo } = JSON.parse(iTabInfosJson);
				//const loadedITabInfos: { [key: number]: ITabInfo } = result[self.TAB_INFOS_KEY];

				for (const propertyName in loadedITabInfos) {
					if (loadedITabInfos.hasOwnProperty(propertyName)) {
						const tabInfo = TabInfo.fromObject(loadedITabInfos[propertyName]);
						// Mark as restored from storage so park.ts can skip the
						// bfcache-based history.go(-1) restore path (bfcache is gone
						// after restart, so history.go(-1) lands on about:blank).
						tabInfo.restoredFromStorage = true;
						// Reset inactivity timer on service-worker restart so tabs that were
						// near the suspension threshold don't get suspended immediately after
						// the browser is reopened (fixes "suspending after just a few minutes").
						if (!tabInfo.parked) {
							tabInfo.time = 0;
						}
						self.tabInfos[propertyName] = tabInfo;
					}
				}
				console.log(`tabInfos loaded`);
				// Issue #4: propagate restoredFromStorage through the newRefId chain.
				// If getTabInfoOrCreate ran BEFORE loadTabInfos completed (race condition),
				// it created a fresh TabInfo for the live tab ID with restoredFromStorage=false.
				// The persisted TabInfo (under the old ID) now has restoredFromStorage=true.
				// Walk the chain and propagate the flag so park.ts goBack() uses
				// window.location.replace(originalUrl) instead of history.go(-1) (which
				// lands on about:blank after restart because bfcache is gone).
				self.propagateRestoredFromStorage();
				// Issue #4: Chrome session restore replaces parked grouped tabs'
				// URLs with about:blank BEFORE the service worker starts, so the
				// tabs.onUpdated listener (registered below) misses those events.
				// Scan all live tabs and revert any blank grouped parked tabs back
				// to park.html?url=ORIGINAL_URL using the persisted TabInfo chain.
				self.recoverBlankParkedTabsOnStartup().catch((e) => {
					console.error('[Issue #4 startup] recovery failed:', e);
				});
			}
		}).catch(console.error);
	}

	/**
	 * Issue #4: After loadTabInfos, propagate restoredFromStorage from
	 * persisted entries to live entries created by getTabInfoOrCreate before
	 * loadTabInfos finished (race condition).
	 *
	 * When getTabInfoOrCreate runs first, it creates a fresh TabInfo for the
	 * live tab ID with restoredFromStorage=false. onTabReplaceDetected copies
	 * that fresh entry to the live ID and sets oldRefId. Later, loadTabInfos
	 * overwrites the old ID with the persisted entry (restoredFromStorage=true),
	 * but the live ID still points to the fresh entry. We walk the oldRefId
	 * chain backward from each fresh entry to find a persisted entry and copy
	 * restoredFromStorage (and parkedUrl if missing) to the live entry.
	 */
	private propagateRestoredFromStorage(): void {
		for (const idStr in this.tabInfos) {
			if (!this.tabInfos.hasOwnProperty(idStr)) continue;
			const liveInfo = this.tabInfos[idStr];
			if (liveInfo == null || liveInfo.restoredFromStorage === true) continue;

			// Walk backward via oldRefId to find a persisted entry.
			let cursor = liveInfo;
			let safety = 0;
			while (cursor != null && cursor.oldRefId != null && safety < 16) {
				const prevInfo = this.tabInfos[cursor.oldRefId];
				if (prevInfo == null) break;
				if (prevInfo.restoredFromStorage === true) {
					liveInfo.restoredFromStorage = true;
					// Also repair parkedUrl if the live entry lost it.
					if (TabManager.isInvalidRestoreUrl(liveInfo.parkedUrl) && !TabManager.isInvalidRestoreUrl(prevInfo.parkedUrl)) {
						liveInfo.parkedUrl = prevInfo.parkedUrl;
					}
					console.log(`[Issue #4] Propagated restoredFromStorage to tab ${idStr} (from origin ${cursor.oldRefId})`);
					break;
				}
				cursor = prevInfo;
				safety++;
			}
		}
	}

	private async recoverBlankParkedTabsOnStartup(): Promise<void> {
		const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
		if (tabs.length === 0) return;
		const liveTabsById = new Map<number, chrome.tabs.Tab>();
		for (const t of tabs) liveTabsById.set(t.id, t);

		// Build a list of blank grouped live tabs (candidates for recovery).
		// These are tabs where Chrome session restore replaced park.html with
		// about:blank BEFORE the service worker started.
		const blankGroupedTabs = tabs.filter(t =>
			t.groupId != null && t.groupId > 0 && TabManager.isInvalidRestoreUrl(t.url));
		if (blankGroupedTabs.length === 0) return;

		// Live window sizes, used to pair persisted windows with live windows
		// when Chrome has reassigned window/tab IDs across a browser restart.
		const liveWindowTabCounts = new Map<number, number>();
		for (const t of tabs)
			liveWindowTabCounts.set(t.windowId, (liveWindowTabCounts.get(t.windowId) ?? 0) + 1);

		// Persisted window sizes (non-closed entries only).
		const persistedWindowTabCounts = new Map<number, number>();
		for (const idStr in this.tabInfos) {
			if (!this.tabInfos.hasOwnProperty(idStr)) continue;
			const info = this.tabInfos[idStr];
			if (info == null || info.closed != null || info.winId == null) continue;
			persistedWindowTabCounts.set(info.winId, (persistedWindowTabCounts.get(info.winId) ?? 0) + 1);
		}

		// Cached window pairing: persisted winId → matched live windowId, or
		// null when the pairing is ambiguous.
		const windowPairCache = new Map<number, number | null>();

		// Track which blank grouped tabs we've already matched to avoid
		// assigning the same persisted TabInfo to multiple live tabs.
		const matchedLiveIds = new Set<number>();

		/**
		 * Match a persisted (winId, idx) position to a live blank grouped tab.
		 * In-session SW cold starts: windowId is still valid, so the match is
		 * exact. After a browser restart Chrome reassigns window IDs, so the
		 * persisted window is paired with the unique live window of the same
		 * tab count first. Ambiguous pairing → no match: recovering the wrong
		 * tab is worse than recovering nothing.
		 */
		const matchByPosition = (winId: number, idx: number): chrome.tabs.Tab | null => {
			let candidateWinId = winId;
			if (!liveWindowTabCounts.has(winId)) {
				if (!windowPairCache.has(winId)) {
					const persistedCount = persistedWindowTabCounts.get(winId) ?? 0;
					const candidates: number[] = [];
					if (persistedCount > 0) {
						for (const [liveWinId, count] of liveWindowTabCounts) {
							if (count === persistedCount) candidates.push(liveWinId);
						}
					}
					windowPairCache.set(winId, candidates.length === 1 ? candidates[0] : null);
				}
				candidateWinId = windowPairCache.get(winId) ?? -1;
				if (candidateWinId === -1) return null;
			}
			return blankGroupedTabs.find(t =>
				!matchedLiveIds.has(t.id) &&
				t.windowId === candidateWinId &&
				t.index === idx) ?? null;
		};

		for (const idStr in this.tabInfos) {
			if (!this.tabInfos.hasOwnProperty(idStr)) continue;
			const originInfo = this.tabInfos[idStr];
			if (originInfo == null || originInfo.parked !== true) continue;
			// Closed entries describe tabs that no longer exist — they must
			// never claim a live blank tab (e.g. a new tab the user opened in
			// a group at the same position).
			if (originInfo.closed != null) continue;
			const recoveredUrl = !TabManager.isInvalidRestoreUrl(originInfo.parkedUrl)
				? originInfo.parkedUrl
				: (!TabManager.isInvalidRestoreUrl(originInfo.lstCapUrl) ? originInfo.lstCapUrl : null);
			if (recoveredUrl == null) continue;

			// Strategy 1: Walk the newRefId chain forward to find the live tab.
			let liveId = parseInt(idStr);
			let cursor = originInfo;
			let safety = 0;
			while (cursor?.newRefId != null && safety < 16) {
				liveId = cursor.newRefId;
				cursor = this.tabInfos[liveId];
				safety++;
			}
			let liveTab = liveTabsById.get(liveId);

			// Strategy 2: If the chain didn't lead to a live blank grouped tab
			// (stale newRefId after restart, or SW woke mid-session), match by
			// persisted window + tab position.
			if (liveTab == null || matchedLiveIds.has(liveTab.id) || liveTab.groupId == null || liveTab.groupId <= 0 || !TabManager.isInvalidRestoreUrl(liveTab.url)) {
				liveTab = matchByPosition(originInfo.winId, originInfo.idx);
			}

			if (liveTab == null) continue;
			if (matchedLiveIds.has(liveTab.id)) continue;
			if (!TabManager.isInvalidRestoreUrl(liveTab.url)) continue;

			matchedLiveIds.add(liveTab.id);

			// Set up the TabInfo for the live tab so onUpdated revert and
			// park.ts goBack() can find it.
			const liveTabInfo = this.tabInfos[liveTab.id];
			if (liveTabInfo != null) {
				liveTabInfo.parked = true;
				if (TabManager.isInvalidRestoreUrl(liveTabInfo.parkedUrl)) {
					liveTabInfo.parkedUrl = recoveredUrl;
				}
			} else {
				const newInfo = new TabInfo(liveTab);
				newInfo.parked = true;
				newInfo.parkedUrl = recoveredUrl;
				newInfo.oldRefId = parseInt(idStr);
				this.tabInfos[liveTab.id] = newInfo;
			}

			console.warn(`[Issue #4 startup] Recovering blank grouped tab ${liveTab.id} (origin ${idStr}) → park.html (url=${recoveredUrl})`);
			const parkTabUrl = parkUrl +
				'?tabId=' + encodeURIComponent(liveTab.id) +
				'&url=' + encodeURIComponent(recoveredUrl) +
				'&title=' + encodeURIComponent(liveTab.title || '') +
				'&sessionId=' + encodeURIComponent(TSSessionId);
			chrome.tabs.update(liveTab.id, { url: parkTabUrl }).catch(console.error);
		}
	}

	private readonly TAB_INFOS_KEY = 'tabInfos';

	constructor() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;

		this.loadTabInfos();

		this.startCommonLoop();

		/** Event ******************************************************************************
		 tabs.onCreated - add to list */
		chrome.tabs.onCreated.addListener(async function(tab: chrome.tabs.Tab) {
			const tabInfo = self.createNewTabInfo(tab);

			if (trace)
				console.trace(`Tab[${tab.id}] Created`, tab);

			self.checkAndTurnOffAutoDiscardable(tab);

			self.historyOpenerController.onNewTab(tab);

			// Check if tab should be suspended (Ctrl+Click or Cmd+Click)
			if (nextTabShouldBeSuspended && tab.active === false && await settings.get('suspendOnCtrlClick')) {
				nextTabShouldBeSuspended = false; // Reset flag

				// Get URL for suspension
				const urlForSuspend = tab.pendingUrl || tab.url;

				// Verify URL is valid before marking for suspension
				// NOTE: Don't save URL here if it's about:blank - we'll get the real URL in onUpdated
				if (urlForSuspend &&
					urlForSuspend !== 'null' &&
					urlForSuspend !== 'undefined' &&
					urlForSuspend !== 'about:blank' &&
					!urlForSuspend.startsWith('chrome-extension://') &&
					!urlForSuspend.startsWith('chrome://')) {
					// Mark tab to suspend when favicon loads
					tabInfo.markedForLoadSuspended = true;
					tabInfo.originalUrlBeforeSuspend = urlForSuspend;
				} else if (urlForSuspend === 'about:blank' || !urlForSuspend) {
					// URL is not ready yet (about:blank or empty), mark for suspension but don't save URL
					// We'll get the real URL in onUpdated
					tabInfo.markedForLoadSuspended = true;
					// Don't set originalUrlBeforeSuspend - we'll get it from updatedTab.url in onUpdated
				}
			}
			if (nextTabShouldBeSuspended && !await settings.get('suspendOnCtrlClick')) {
				// Reset flag if setting is disabled
				nextTabShouldBeSuspended = false;
			}

			if (tab.active === false)
				if (await settings.get('openUnfocusedTabDiscarded') == true) {
					tabInfo.markedForDiscard = true;
				}
		});

		/** Event ******************************************************************************
		 tabs.onReplaced */
		chrome.tabs.onReplaced.addListener((addedTabId: number, removedTabId: number) => {
			self.onTabReplaceDetected(addedTabId, removedTabId);
		});

		/** Event ******************************************************************************
		 tabs.onUpdated */
		chrome.tabs.onUpdated.addListener((_tabId: number, changeInfo: TabChangeInfo, tab: chrome.tabs.Tab) => {
			const tabInfo = self.getTabInfoOrCreate(tab);

			this.historyOpenerController.onTabUpdate(_tabId, changeInfo);

			// Issue #4: Chrome session restore may replace the URL of a parked
			// tab with about:blank / about:newtab / chrome://newtab/ when the
			// extension URL is blocked during placeholder reconstruction. When
			// the user later activates that blank tab, Chrome fires onUpdated and
			// we revert it back to park.html so the user can unsuspend it.
			//
			// This also catches the case where park.ts goBack() navigates via
			// history.go(-1) and briefly lands on about:blank — but since goBack()
			// now uses window.location.replace(originalUrl) after restart, that
			// path no longer lands on blank, so this revert won't re-trigger and
			// trap the user back on park.html.
			//
			// Issue #4: Chrome session restore may replace the parked tab's URL
			// with about:blank BEFORE the service worker starts. In that case,
			// changeInfo.url is NOT set when the user later activates the blank
			// tab (the URL didn't change — it was already blank). So we also
			// check tab.url (the current URL) when the tab is grouped (the
			// Chrome bug only affects grouped tabs) and the URL is blank.
			//
			// A live URL transition (changeInfo.url set) on a NON-discarded tab
			// is a deliberate user/page navigation (typed about:blank, a login
			// redirect, etc.) — reverting it would bounce the user back to
			// park.html. Chrome's session-restore race NEVER fires changeInfo.url
			// (the URL was replaced before the SW started), so the revert only
			// runs for: (a) Chrome-side replacements of DISCARDED parked tabs
			// (never user-driven), and (b) events that carry no URL change at
			// all while the current URL is blank — the activation signature of
			// a tab Chrome blanked before the SW started.
			const blankUrlChanged = changeInfo.url != null && TabManager.isInvalidRestoreUrl(changeInfo.url)
				&& tab.discarded === true;
			const blankUrlOnGroupedTab = changeInfo.url == null
				&& tab.groupId != null && tab.groupId > 0
				&& tab.url != null
				&& TabManager.isInvalidRestoreUrl(tab.url)
				&& !tab.url.startsWith(parkUrl);
			if ((blankUrlChanged || blankUrlOnGroupedTab) && tabInfo.parked === true) {
				const recoveredUrl = !TabManager.isInvalidRestoreUrl(tabInfo.parkedUrl)
					? tabInfo.parkedUrl
					: (!TabManager.isInvalidRestoreUrl(tabInfo.lstCapUrl) ? tabInfo.lstCapUrl : null);
				if (recoveredUrl != null) {
					console.warn(`[Issue #4] Parked tab ${tab.id} URL is blank (changeInfo.url=${changeInfo.url ?? 'null'}, tab.url=${tab.url}) — reverting to park.html (original=${recoveredUrl})`);
					const parkTabUrl = parkUrl +
						'?tabId=' + encodeURIComponent(tab.id) +
						'&url=' + encodeURIComponent(recoveredUrl) +
						'&title=' + encodeURIComponent(tab.title || '') +
						'&sessionId=' + encodeURIComponent(TSSessionId);
					chrome.tabs.update(tab.id, { url: parkTabUrl }).catch(console.error);
					return;
				}
			}

			if (trace)
				console.trace(`Tab[${tab.id}] updated: `, changeInfo, tab);

			if (changeInfo.discarded == false && tab.active == true && TabManager.isTabParked(tab)) {
				// Late-path trace: this prefetch is the BG side of the same request the
				// park page sends as soon as its script runs. `prefetch:*` and
				// `getScreen:*` marks share the SW timeline (ScreenshotController.trace),
				// which is how a duplicate IndexedDB read becomes visible.
				if (getScreenCache != null) {
					ScreenshotController.trace('prefetch:skip-cache-occupied', Date.now(), {
						tid: tab.id,
						cacheTid: getScreenCache.tabId,
					});
				} else
					try {
						const sessionId = parseUrlParam(tab.url, 'sessionId');
						const tabId = parseUrlParam(tab.url, 'tabId');
						if (sessionId != null && tabId != null) {
							const tPrefetch = Date.now();
							ScreenshotController.trace('prefetch:start', tPrefetch, { tid: tabId, sid: sessionId });
							/* TODO-v4: Extract this business logic from TabManager to ScreenshotController.ts */
							getScreenCache = {
								sessionId: sessionId,
								tabId: tabId,
								getScreenPromise: new Promise<void>((resolve) => {
									ScreenshotController.getScreen(tabId, sessionId, (screen, pixRat, zoomFactor) => {
										// The entry can be GONE (the park page consumed it and
										// cleared the cache) or REPLACED by another tab's prefetch.
										// Writing into a replaced entry would poison it with this
										// tab's screenshot, so ownership is checked first.
										const cacheEntry = getScreenCache;
										const ownsEntry = ScreenshotController.cacheEntryOwnedBy(cacheEntry, tabId, sessionId);
										ScreenshotController.trace('prefetch:done', Date.now(), {
											tid: tabId,
											ms: Date.now() - tPrefetch,
											bytes: screen == null ? 0 : screen.length,
											// pinned=true: the entry THIS request created is still in
											// place, so the dataURL stays in memory until the park
											// page asks for it.
											pinned: ownsEntry,
											// replaced=true: a different (tab, session) owns the cache
											// now — this answer is dropped instead of poisoning it.
											replaced: cacheEntry != null && !ownsEntry,
										});
										if (ownsEntry) {
											cacheEntry.screen = screen;
											cacheEntry.pixRat = pixRat;
											// Issue #68: keep the persisted zoom in the cache entry
											cacheEntry.zoomFactor = zoomFactor;
											if (debugScreenCache)
												console.log('Screen cached.');
										} else if (debugScreenCache) {
											console.log('Screen cache outdated!');
										}
										resolve(); // Always resolve, even if cache was cleared
									});
								})
							};
						} else
							ScreenshotController.trace('prefetch:skip-no-params', Date.now(), { tid: tab.id });
					} catch (e) {
						console.error(e);
					}
			}

			try {
				if (tab.active == false && tab.status === 'loading') {
					if (tabInfo.markedForDiscard == true) {
						if (tab.favIconUrl != null && tab.title != null && tab.title != tab.url) {
							console.log('Discarding Tab: ', tab.url);
							discardTab(tab.id);
							tabInfo.discarded = true;
						}
					}
				}
			} catch (e) {
				console.error(e);
			}

			// Check if tab should be suspended without screenshot (Ctrl/Cmd+Click)
			if (tabInfo.markedForLoadSuspended === true && tab.active === false) {
				// Wait for status=complete to ensure we have all metadata
				if (tab.status === 'complete') {
					// Poll for favicon with retries
					const MAX_ATTEMPTS = 10;
					const POLL_INTERVAL_MS = 200;
					let attempts = 0;

					const pollForFavicon = () => {
						attempts++;
						chrome.tabs.get(tab.id).then((updatedTab) => {
							// Get the URL - prefer saved URL, but use current tab URL if not saved or if saved was about:blank
							let originalUrl = tabInfo.originalUrlBeforeSuspend;
							if (!originalUrl || originalUrl === 'about:blank') {
								originalUrl = updatedTab.url;
							}

							// Verify URL is valid and not still about:blank
							if (!originalUrl ||
								originalUrl === 'null' ||
								originalUrl === 'undefined' ||
								originalUrl === 'about:blank' ||
								originalUrl.startsWith('chrome-extension://') ||
								originalUrl.startsWith('chrome://')) {

								// If we haven't reached max attempts and URL is still about:blank, keep trying
								if (originalUrl === 'about:blank' && attempts < MAX_ATTEMPTS) {
									setTimeout(pollForFavicon, POLL_INTERVAL_MS);
									return;
								}

								// Clear flags and do NOT park
								tabInfo.markedForLoadSuspended = false;
								tabInfo.originalUrlBeforeSuspend = null;
								return;
							}

							// Check if we have favicon or reached max attempts
							if (updatedTab.favIconUrl || attempts >= MAX_ATTEMPTS) {
								let url = parkUrl;
								url += '?tabId=' + encodeURIComponent(updatedTab.id);
								url += '&title=' + encodeURIComponent(updatedTab.title || 'New Tab');
								url += '&url=' + encodeURIComponent(originalUrl);
								url += '&sessionId=' + encodeURIComponent(TSSessionId);
								if (updatedTab.favIconUrl)
									url += '&icon=' + encodeURIComponent(updatedTab.favIconUrl);

								// Clear flags
								tabInfo.markedForLoadSuspended = false;
								tabInfo.originalUrlBeforeSuspend = null;

								setTimeout(() => {
									chrome.tabs.update(updatedTab.id, { url: url }).then(() => {
										self.markTabParked(updatedTab);
									}).catch(console.error);
								}, 0);
							} else {
								// Favicon not ready yet, try again
								setTimeout(pollForFavicon, POLL_INTERVAL_MS);
							}
						}).catch(console.error);
					};

					// Start polling after initial delay
					setTimeout(pollForFavicon, POLL_INTERVAL_MS);

					return; // Skip further processing
				}
			}

			if (debug && Object.keys(changeInfo).length == 1 && Object.keys(changeInfo)[0] == 'title')
				return;

			if (Object.keys(changeInfo).length == 1 && Object.keys(changeInfo)[0] == 'favIconUrl')
				return;

			let captured = false;

			if (changeInfo.status === 'complete') {
				if (debug)
					console.log('Tab Updated', tab);

				tabInfo.nonCmpltInput = false;

				if (tab.active === true) {
					if (TabManager.isTabURLAllowedForPark(tab)) {
						setTimeout(function() {
							void tabCapture.captureTab(tab);
						}, 150);
						captured = true;
					}

					/* Change Icon to green */
					void new BrowserActionControl(settings, whiteList, ContextMenuController.menuIdMap, pauseTics).updateStatus(tab);
				}

				if (TabManager.isTabParked(tab))
					chrome.tabs.getZoom(tab.id, function(zoomFactor) {
						if (zoomFactor != 1.0)
							chrome.tabs.setZoom(tab.id, 1.0)
								.catch(console.error);
					});
			}

			if (changeInfo.url != null) {
				if (tabInfo.parkedUrl != null &&
					tabInfo.parkedUrl != changeInfo.url) {
					// Clear parkedUrl only when navigating to a new regular URL (not parkUrl)
					if (changeInfo.url.indexOf(parkUrl) !== 0) {
						tabInfo.parkedUrl = null;
					}
				}
			}

			if (TabManager.isTabParked(tab)) {
				tabInfo.parked = true;
				if (changeInfo.discarded != null && changeInfo.discarded == false)
					tabInfo.discarded = false;
			} else {
				tabInfo.parked = false;

				if (tab.active == true)
					if (!captured && changeInfo.status != 'loading')
						setTimeout(function() {
							void tabCapture.captureTab(tab);
						}, 150);
			}
		});

		/** Event ******************************************************************************
		  tabs.onRemoved - load if unloaded, remove from list
		 ***************************************************************************************/
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		chrome.tabs.onRemoved.addListener(function(tabId, removeInfo: chrome.tabs.TabRemoveInfo) {
			if (trace)
				console.trace(`Tab[${tabId}] removed`);

			self.markTabClosed(tabId);

			self.historyOpenerController.onRemoveTab(tabId);
		});

	  /** Event ******************************************************************************
		 tabs.onSelectionChanged - load if unloaded, reset inactivity */
		chrome.tabs.onActivated.addListener(function(activeInfo) {

			//console.log(`Fired: OnTab Activated: ${activeInfo.tabId}`, activeInfo);

			const processedPromise = new Promise<chrome.tabs.Tab>((resolve, reject) => {

				let retries = 0;

				const attemptGetTab = async () => {
					if (retries > 5) {
						console.error('Can\'t request Tab object on TabActivated (5 retries left)', activeInfo);
						reject();
						return;
					}
					if (retries > 1) {
						console.warn(`Trying to request Tab object on TabActivated (${retries})`, activeInfo);
					}
					retries++;

					try {
						const tab = await chrome.tabs.get(activeInfo.tabId);
						if (tab != null) {
							resolve(tab);
						} else {
							// Tab is null, retry after delay
							setTimeout(attemptGetTab, 150);
						}
					} catch (e) {
						console.log(e);
						// Continue retrying after delay
						setTimeout(attemptGetTab, 150);
					}
				};

				// Start first attempt
				void attemptGetTab();

			});

			processedPromise.then(async (tab: chrome.tabs.Tab) => {

				//if (debug) {
					console.log(`OnTab Activated: ${activeInfo.tabId}`, tab);
				//}

				self.markTabActivated(tab);

				try {
					if (TabManager.isTabParked(tab)) {
						if (await settings.get('autoRestoreTab'))
							self.unsuspendTab(tab);
					} else if (!tab.discarded && await settings.get('animateTabIconSuspendTimeout'))
						chrome.tabs.sendMessage(activeInfo.tabId, {
							method: '[AutomaticTabCleaner:highliteFavicon]',
							highliteInfo: { suspendPercent: 0 }
						}).catch(console.error);
				} catch (e) {
					console.error(e);
				}

				try {
					if (/*isTabURLAllowedForPark(tab) &&*/ !TabManager.isTabParked(tab) && tab.url.indexOf(sessionsPageUrl) == -1) {
						if (!tab.discarded)
							(function(closureTab) {
								setTimeout(function() {
									void tabCapture.captureTab(closureTab, <CaptureTabOptions>{ checkActiveTabNotChanged: true });
								}, 400);
							})(tab);
					}
				} catch (e) {
					console.error(e);
				}

				try {
					if (tab.url.indexOf(sessionsPageUrl) == 0)
						chrome.tabs.sendMessage(tab.id, { 'method': '[AutomaticTabCleaner:updateSessions]' }).catch(console.error);
					if (tab.url.indexOf(historyPageUrl) == 0)
						chrome.tabs.sendMessage(tab.id, { 'method': '[AutomaticTabCleaner:updateHistoryPage]' }).catch(console.error);
				} catch (e) {
					console.error(e);
				}

				/* Change Icon to green */
				void new BrowserActionControl(settings, whiteList, ContextMenuController.menuIdMap, pauseTics).updateStatus(tab);
			}).catch(console.error);
		});
	}

	private onTabReplaceDetected(addedTabId: number, removedTabId: number): TabInfo {
		if (trace)
			console.trace(`Tab Replaced: ${removedTabId} -> ${addedTabId}`, this.tabInfos);

		this.tabInfos[addedTabId] = this.tabInfos[removedTabId];
		this.tabInfos[addedTabId].id = addedTabId;
		this.tabInfos[addedTabId].oldRefId = removedTabId;
		this.tabInfos[removedTabId].newRefId = addedTabId;

		chrome.tabs.get(addedTabId, (tab) => {
			if (tab == null)
				return;
			if (tab.url.indexOf(parkUrl) == 0) {
				const originTabId = parseInt(parseUrlParam(tab.url, 'tabId'));
				const parkOriginalUrl = parseUrlParam(tab.url, 'url');

				if (originTabId === removedTabId) {
					this.tabInfos[addedTabId].originRefId = removedTabId;
				} else {
					// Issue #4: preserve the closed intermediate entry as a real TabInfo
					// instance so it keeps toObject() and other class behaviour.
					const removedInfo = this.tabInfos[removedTabId];
					if (removedInfo != null) {
						if (typeof removedInfo.toObject === 'function') {
							this.tabInfos[removedTabId] = TabInfo.fromObject(removedInfo.toObject());
						} else {
							this.tabInfos[removedTabId] = TabInfo.fromObject(removedInfo as unknown as ITabInfo);
						}
						// The live entry and the removed entry alias the same object at
						// this point, so the copy was built from data whose _id was
						// already overwritten with addedTabId. Restore the entry's own
						// identity — it is looked up by key, but its serialized id must
						// not claim to be the live tab.
						this.tabInfos[removedTabId].id = removedTabId;
						this.tabInfos[removedTabId].oldRefId = originTabId;
					}
					this.markTabClosed(removedTabId);
					console.warn(`Tab Replaced: ${removedTabId} -> ${addedTabId} - Intermediate replace -> closed ${removedTabId}, origin=${originTabId}`);
				}

				// Issue #4: repair stale parkedUrl from the live park.html URL.
				if (TabManager.isInvalidRestoreUrl(this.tabInfos[addedTabId].parkedUrl) && !TabManager.isInvalidRestoreUrl(parkOriginalUrl)) {
					console.warn(`Tab Replaced: ${removedTabId} -> ${addedTabId} - Repairing parkedUrl from park.html URL`);
					this.tabInfos[addedTabId].parkedUrl = parkOriginalUrl;
				}
				//params.set('tabId', addedTabId.toString());
				///// ******** Looks like it does not working!!!!!!!
				//chrome.tabs.update(addedTabId, { url: url.toString() }).catch(console.error);
				//^^^^ Where to store tab-key in case of chrome.tabs.update() not working??????
			}
		});


		if (trace)
			console.trace(`Tab Replaced: ${removedTabId} -> ${addedTabId} complete`, this.tabInfos);

		return this.tabInfos[addedTabId];
	}

	private startCommonLoop() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;

		if (this.commonInterval != null) {
			clearInterval(this.commonInterval);
			this.commonInterval = null;
		}

		// @ts-ignore
		this.commonInterval = setInterval(() => {
			void self.storeTabInfos();
			self.clearClosedTabs();
		}, this.COMMON_LOOP_PERIOD_MS);
	}

	/***************************************************************************************
	 * Methods
	 **************************************************************************************/

	/*** Methods **/

	init(options: IntOptions) {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;

		// get all windows with tabs
		chrome.windows.getAll({ 'populate': true }, async function(wins) {
			try {
				let i, j, id, firstWindow;
				// get all tabs, init array with 0 inactive time
				for (i in wins) {
					if (wins.hasOwnProperty(i)) {
						if (firstWindow == null)
							firstWindow = wins[i].id;

						for (j in wins[i].tabs) {
							if (wins[i].tabs.hasOwnProperty(j)) {
								id = wins[i].tabs[j].id;

								/* TURN OFF AUTO DISCARDABLE */
								self.checkAndTurnOffAutoDiscardable(wins[i].tabs[j]);

								// HISTORY SUPPORT LOGIC
								self.historyOpenerController.collectInitialTabState(wins[i].tabs[j]);

								if (options == null || options.reloadSettings == null || options.reloadSettings == false)
									if (TabManager.isTabURLAllowedForPark(wins[i].tabs[j]) && wins[i].tabs[j].discarded == false)
										tabCapture.injectJS(id, wins[i].tabs[j]);

								/* COLLECT TABS INFO */
								self.getTabInfoOrCreate(wins[i].tabs[j]);
							}
						}
					}
				}
			} catch (e) {
				console.error('Exception while restoreTabFromLstSession:', e);
			}
		});
	}

	async unsuspendTab(tab: chrome.tabs.Tab) {
		if (tab.discarded == true) {
			markForUnsuspend(tab);
			chrome.tabs.reload(tab.id, ).catch(console.error)
		} else {
			if (tab.status == 'loading') {
				// park.html is still loading — honour reloadTabOnRestore:
				// true  → navigate directly to avoid a race with the not-yet-ready page script
				// false → write the marker; park.ts reads it via parkData.isTabMarkedForUnsuspend
				//         and calls historyFallback() (window.history.go(-1)), preserving bfcache
				const reloadTabOnRestore = await settings.get('reloadTabOnRestore');
				if (reloadTabOnRestore === true) {
					const restoreUrl = this.resolveValidRestoreUrl(tab.url, tab.id);
					if (restoreUrl != null) {
						// The park page is still loading, so it never receives
						// RestoreMessage and never sends [AutomaticTabCleaner:TabUnsuspended] —
						// its BG-side effects (unsuspend bookkeeping + form-restore
						// expectation) must happen here, BEFORE the navigation, or
						// inject.ts's getFormRestoreDataAndRemove() finds no tabMap
						// entry and the saved form data is silently lost.
						this.setTabUnsuspended(tab);
						formRestoreController.expectRestore(tab.id, tab.id, restoreUrl);
						chrome.tabs.update(tab.id, { 'url': restoreUrl }).catch(console.error);
					} else {
						console.error(`[unsuspendTab] No valid restore URL for tab ${tab.id}, aborting navigation`, tab.url);
					}
				} else {
					markForUnsuspend(tab);
				}
			} else {
				// Get originRefId if tab was replaced (Chrome changes tab ID on discard/restore)
				const tabInfo = this.getTabInfoById(tab.id);
				const originRefId = tabInfo?.originRefId;

				chrome.runtime.sendMessage({
					'method': '[AutomaticTabCleaner:RestoreMessage]',
					'tab': tab,
					'originRefId': originRefId  // Include old tab ID for matching in park.html
				}).catch(console.error);
			}
		}
	}

	private resolveValidRestoreUrl(parkUrlStr: string, tabId: number): string | null {
		let targetUrl = parseUrlParam(parkUrlStr, 'url');
		if (!TabManager.isInvalidRestoreUrl(targetUrl))
			return targetUrl;

		const tabInfo = this.getTabInfoById(tabId);
		if (tabInfo != null) {
			if (!TabManager.isInvalidRestoreUrl(tabInfo.parkedUrl))
				return tabInfo.parkedUrl;
			if (!TabManager.isInvalidRestoreUrl(tabInfo.lstCapUrl))
				return tabInfo.lstCapUrl;
		}
		return null;
	}

	private markTabClosed(tabId: string | number) {
		const tabInfo = this.getTabInfoById(tabId);

		if (tabInfo != null)
			this.tabInfos[tabId].closed = <TabInfoClosedInfo>{
				at: Date.now(),
				tsSessionId: TSSessionId,
			};
		else {
			console.error(`TabManager.markTabDeleted() tabInfo not found for tabId: `, tabId);
		}
	}

	private deleteTab(tabId: string) {
		if (this.tabInfos.hasOwnProperty(tabId))
			delete this.tabInfos[tabId];
	}

	public createNewTabInfo(tab: chrome.tabs.Tab): TabInfo {
		const tabInfo = new TabInfo(tab);
		return this.tabInfos[tab.id] = tabInfo;
	}

	getTabInfoOrCreate(tab: chrome.tabs.Tab): TabInfo {
		let tabInfo = this.getTabInfoById(tab.id);

		/* If Parked Tab (Usually after browser restart) */
		if(tabInfo == null && tab.url != null && tab.url.startsWith(parkUrl)) {
			const removedTabId = parseInt(parseUrlParam(tab.url, 'tabId'));
			const originalUrl = parseUrlParam(tab.url, 'url');
			console.log(`Found parked[${removedTabId}] Tab[${tab.id}] without TabInfo, starting id replace..`);
			if (this.tabInfos[removedTabId] == null) {
				// Create TabInfo with proper original data
				const restoredTabInfo = new TabInfo({ id: removedTabId, url: originalUrl } as chrome.tabs.Tab);
				restoredTabInfo.parkedUrl = originalUrl;
				restoredTabInfo.parked = true;
				this.tabInfos[removedTabId] = restoredTabInfo;
			} else if (TabManager.isInvalidRestoreUrl(this.tabInfos[removedTabId].parkedUrl) && !TabManager.isInvalidRestoreUrl(originalUrl)) {
				// Issue #4: repair stale parkedUrl from the live park.html URL before the replace chain is built.
				console.warn(`Repairing stale parkedUrl for parked[${removedTabId}] from park.html URL`);
				this.tabInfos[removedTabId].parkedUrl = originalUrl;
			}
			tabInfo = this.onTabReplaceDetected(tab.id, removedTabId);
		}

		if (tabInfo == null)
			tabInfo = this.createNewTabInfo(tab);

		return tabInfo;
	};

	getTabInfoById(tabId: string | number): TabInfo {
		try {
			return this.tabInfos[tabId];
			// eslint-disable-next-line @typescript-eslint/no-unused-vars
		} catch (e) {}
	}
	findReplacedTabById(tabId: number): TabInfo {
		let tab = this.getTabInfoById(tabId);
		if (tab == null) {
			const replacedTabId = this.findReplacedTabId(tabId);
			tab = this.getTabInfoById(replacedTabId);
		}
		return tab;
	}

	findReplacedTabId(tabId: number): number {
		const tabInfo = this.getTabInfoById(tabId);
		if (tabInfo && tabInfo.newRefId != null)
			tabId = tabInfo.newRefId;
		return tabId;
	}

	private markTabActivated(tab: chrome.tabs.Tab) {
		const tabInfo = this.getTabInfoById(tab.id);
		if (tabInfo != null) {
			tabInfo.lstSwchTime = Date.now();
			//const tabInfo = new TabInfo(tab);
			tabInfo.swch_cnt++;
			tabInfo.time = 0;
			tabInfo.active_time += TabObserver.tickSize * (TabManager.isAudible(tab) ? 1.5 : 1);
			tabInfo.suspended_time = 0;
			tabInfo.parkTrys = 0;
		} else {
			console.warn(`markTabActivated: TabInfo was not registered!`, tab);
		}
	}

	markTabParked(tab: chrome.tabs.Tab) {
		const tabInfo = this.getTabInfoOrCreate(tab);
		if (tabInfo.parkedUrl != null) {
			if (extractHostname(tabInfo.parkedUrl) == extractHostname(tabInfo.lstCapUrl))
				tabInfo.parkedCount += 1;
			else
				tabInfo.parkedCount = 0;
		} else
			tabInfo.parkedCount += 1;

		if (tab.url.indexOf(parkUrl) == 0)
			tabInfo.parkedUrl = TabManager.getParameterByName('url', tab.url); //getTabInfo(tab).lstCapUrl;
		else
			tabInfo.parkedUrl = tab.url;

		tabInfo.parked = true;
	}

	markTabParkedFromInject(tabId: number) {
		const tabInfo = this.getTabInfoById(tabId);
		if (tabInfo != null)
			tabInfo.parked = true;
	}

	setTabUnsuspended(tab: chrome.tabs.Tab) {
		const tabInfo = this.getTabInfoOrCreate(tab);
		tabInfo.time = 0;
		tabInfo.suspended_time = 0;
		tabInfo.parkTrys = 0;
	}


	setLastCaptureUrl(tab: chrome.tabs.Tab) {
		const tabInfo = this.getTabInfoOrCreate(tab);
		tabInfo.lstCapUrl = tab.url;
		tabInfo.lstCapTime = Date.now();
	}

	public calculateAndMarkClosedTabs(openedChromeTabs: { [key: number]: chrome.tabs.Tab }) {

		const suspendedChromeTabs = {};
		Object.values(openedChromeTabs).forEach((tab) => {
			if (tab.url.indexOf(parkUrl) == 0) {
				const originTabId = parseUrlParam(tab.url, 'tabId');
				suspendedChromeTabs[originTabId] = tab;
			}
		});

		// Grace period before marking tabs as closed to handle API timing issues
		const GRACE_PERIOD_MS = 30000; // 30 seconds

		for (const tabId in this.tabInfos) {
			if (this.tabInfos.hasOwnProperty(tabId)) {
				const tabInfo = this.tabInfos[tabId];
				if (openedChromeTabs[tabId] == null && suspendedChromeTabs[tabId] == null) {
					if (tabInfo.closed == null) {
						// Mark as potentially closed, but give grace period
						if (!tabInfo.missingCheckTime) {
							tabInfo.missingCheckTime = Date.now();
						} else if (Date.now() - tabInfo.missingCheckTime > GRACE_PERIOD_MS) {
							// Only mark as closed after grace period
							console.log(`Tab ${tabId} marked as closed after grace period`);
							tabInfo.closed = <TabInfoClosedInfo>{
								at: Date.now(),
								tsSessionId: TSSessionId,
							};
							tabInfo.missingCheckTime = null;
						}
					}
				} else {
					// Tab found again, clear missing check
					if (tabInfo.missingCheckTime != null) {
						tabInfo.missingCheckTime = null;
					}
				}
			}
		}
	}

	clearClosedTabs() {
		for (const tabId in this.tabInfos) {
			if (this.tabInfos.hasOwnProperty(tabId)) {
				const tabInfo = this.tabInfos[tabId];
				if (tabInfo == null) {
					console.warn(`TabInfo[${tabId}] exist, but undefined!`);
					this.deleteTab(tabId);
				}
				else if (tabInfo.closed != null) {
					if (Date.now() > tabInfo.closed.at + this.TAB_INFO_CLEANUP_TTL_MS) {
						console.log(`Clear closed tab[${tabId}]`, tabInfo);
						this.deleteTab(tabId);
					}
				}
			}
		}
	}

	private async isTabException(tab: chrome.tabs.Tab) {
		// Audible
		if (TabManager.isAudible(tab) && await settings.get('ignoreAudible'))
			return true;

		// Pinned Tab
		if (tab.pinned == true && await settings.get('pinned'))
			return true;

		// Grouped Tab
		if (tab.groupId !== -1 && await settings.get('ignoreSuspendGroupedTabs'))
			return true;

		// Split View Tab (Chrome 145+)
		// Prevent discard of tabs in ACTIVE Split View - they become black screen and unrecoverable
		// Protection only applies to Split Views that are currently active (user is viewing them)
		if (await settings.get('ignoreSuspendSplitViewTabs')) {
			const SPLIT_VIEW_ID_NONE = -1; // Fallback for older Chrome versions
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const splitViewIdNone = (chrome.tabs as any).SPLIT_VIEW_ID_NONE ?? SPLIT_VIEW_ID_NONE;
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const splitViewId = (tab as any).splitViewId;

			// If tab is in Split View, check if the Split View is currently active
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
						return true; // Active Split View - protect from suspend
					}
				} catch (e) {
					// Fallback: if query fails (old Chrome), allow suspension
					console.warn('[isTabException] Split View query failed:', e);
				}
			}
		}

		//Tab Ignore List
		// eslint-disable-next-line no-undef
		if (ignoreList.isTabInIgnoreTabList(tab.id))
			return true;

		// Not complete input
		// eslint-disable-next-line no-undef
		if (this.getTabInfoOrCreate(tab).nonCmpltInput)
			return true;

		return false;
	}

	async isExceptionTab(tab: chrome.tabs.Tab) {
		try {
			return await this.isTabException(tab) || whiteList.isURIException(tab.url);
		} catch (ex) {
			console.error(ex);
			return await this.isTabException(tab);
		}
	}

	checkAndTurnOffAutoDiscardable(tab: chrome.tabs.Tab) {
		if (tab.autoDiscardable === true)
			try {
				chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(console.error);
			} catch (error) {
				if (error.message.includes('split mode')) {
					console.log('Tab is in split mode, skipping autoDiscardable setting');
				} else {
					throw error;
				}
			}
	};

	private static readonly CHROME_STORE_URL_1 = 'https://chrome.google.com/webstore';
	private static readonly CHROME_STORE_URL_2 = 'https://chromewebstore.google.com';

	/*** Static ***/
	static isTabURLAllowedForPark(tab: chrome.tabs.Tab) {
		return (tab.url.substring(0, tab.url.indexOf(':')) == 'http' ||
			( tab.url.substring(0, tab.url.indexOf(':')) == 'https' && (
				tab.url.indexOf(TabManager.CHROME_STORE_URL_1) < 0
				&& tab.url.indexOf(TabManager.CHROME_STORE_URL_2) < 0
			) ) ||
			tab.url === wizardPageUrl);
	}

	static canTabBeScripted(tab: chrome.tabs.Tab): boolean {
		return tab.url.indexOf('chrome://extensions/') < 0
			&& tab.url.indexOf('chrome://settings/') < 0
			&& tab.url.indexOf(TabManager.CHROME_STORE_URL_1) < 0
			&& tab.url.indexOf(TabManager.CHROME_STORE_URL_2) < 0;
	}

	static isTabParked(tab: chrome.tabs.Tab) {
		// tab.url is optional in the chrome API — a tab without a URL is never parked.
		return tab.url != null && tab.url.substring(0, tab.url.indexOf('?')) === parkUrl;
	};

	static isAudible(tab: chrome.tabs.Tab) {
		return (typeof tab.audible == 'boolean' && tab.audible == true);
	}

	static isPassGroupedTabsRules(tab: chrome.tabs.Tab, ignoreCloseGroupedTabs: boolean) {
		return tab.groupId === -1 || (tab.groupId !== -1 && !ignoreCloseGroupedTabs);
	}

	static getParameterByName(name, url) {
		//debugger;
		if (!url) url = window.location.href;
		// eslint-disable-next-line no-useless-escape
		name = name.replace(/[\[\]]/g, '\\$&');
		const regex = new RegExp('[?&]' + name + '(=([^&#]*)|&|#|$)'),
			results = regex.exec(url);
		if (!results) return null;
		if (!results[2]) return '';
		return decodeURIComponent(results[2].replace(/\+/g, ' '));
	}

	static isInvalidRestoreUrl(url: string | null | undefined): boolean {
		if (url == null || url === '')
			return true;
		const lower = url.toLowerCase();
		return lower === 'about:blank'
			|| lower === 'about:newtab'
			|| lower === 'chrome://newtab/'
			|| lower.startsWith('chrome://newtab');
	}

	static tabExist(windows: chrome.windows.Window[], tabId: number) {
		for (const i in windows)
			if (windows.hasOwnProperty(i))
				for (const j in windows[i].tabs)
					if (windows[i].tabs.hasOwnProperty(j))
						if (windows[i].tabs[j].id == tabId)
							return windows[i].tabs[j];
		return null;
	}

	/**
	 * Issue #68 (cold start): moved here from BGMessageListener so the EARLY
	 * message listener in background.ts (registered in the SW's first turn,
	 * before the async settings-init chain constructs BGMessageListener) can
	 * answer [TS:dataForParkPage] for a restored park.html. The free functions
	 * it calls (getStartDiscarted, isTabMarkedForUnsuspend, ...) are globals
	 * shared through importScripts — they resolve at call time.
	 */
	async buildParkPageData(tabId: number, sessionId: string, senderTab?: chrome.tabs.Tab): Promise<ParkPageDataBGResponse> {
		const tabInfo = this.findReplacedTabById(tabId);
		let parkedUrl: string | null = null;
		let tabInfoObject: ITabInfo | null = null;
		let restoredFromStorage = false;

		if (tabInfo != null) {
			if (typeof tabInfo.toObject === 'function') {
				tabInfoObject = tabInfo.toObject();
			} else {
				// Plain object fallback (e.g. after structuredClone corruption)
				tabInfoObject = tabInfo as unknown as ITabInfo;
			}
			parkedUrl = tabInfo.parkedUrl ?? (tabInfoObject as ITabInfo).parkedUrl ?? null;
			restoredFromStorage = tabInfo.restoredFromStorage === true;
		}

		// Issue #4: senderTab is the live tab that sent the message. It already
		// carries the live URL (park.html?...) and groupId — no extra chrome.tabs
		// call needed. This matters for restore-modes stability: an extra
		// chrome.tabs.query({}) here delayed parkData delivery enough to make
		// the restore-modes E2E test flaky when tab.status='loading'.
		const liveParkHtmlUrl = senderTab?.url != null
			? TabManager.getParameterByName('url', senderTab.url)
			: null;
		const isGrouped = senderTab != null && senderTab.groupId != null && senderTab.groupId > 0;

		// Issue #4: if the persisted TabInfo lost its parkedUrl, recover it from
		// the live park.html URL that still carries the original URL in its query.
		if (TabManager.isInvalidRestoreUrl(parkedUrl)) {
			const fallbackUrl = liveParkHtmlUrl;
			if (fallbackUrl != null && !TabManager.isInvalidRestoreUrl(fallbackUrl)) {
				parkedUrl = fallbackUrl;
				if (tabInfoObject == null) {
					const minimalTabInfo = new TabInfo(<chrome.tabs.Tab>{ id: tabId, url: fallbackUrl });
					minimalTabInfo.parkedUrl = fallbackUrl;
					minimalTabInfo.parked = true;
					tabInfoObject = minimalTabInfo.toObject();
				} else {
					tabInfoObject.parkedUrl = fallbackUrl;
				}
			}
		}

		return {
			startDiscarded: await getStartDiscarted(),
			startAt: await getStartedAt(),
			isFirstTimeTabDiscard: isFirstTimeTabDiscard(tabId),
			parkedUrl: parkedUrl,
			tabInfo: tabInfoObject,
			isTabMarkedForUnsuspend: isTabMarkedForUnsuspend(tabId, sessionId, { remove: true }),
			reloadTabOnRestore: await getReloadTabOnRestore(),
			tabIconStatusVisualize: await getTabIconStatusVisualize(),
			tabIconOpacityChange: await getTabIconOpacityChange(),
			screenshotCssStyle: await getScreenshotCssStyle(),
			restoreEvent: await getRestoreEvent(),
			parkBgColor: await getParkBgColor(),
			restoreButtonView: await getRestoreButtonView(),
			restoredFromStorage: restoredFromStorage,
			isGrouped: isGrouped,
		};
	}
}

if (typeof module != 'undefined')
	module.exports = {
		TabManager,
	}