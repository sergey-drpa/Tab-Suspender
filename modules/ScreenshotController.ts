// debugScreenCache is declared globally

// eslint-disable-next-line @typescript-eslint/no-unused-vars
class ScreenshotController {

	private static debug = false;

	// ── Late-path tracing (Issue #68 perf) ────────────────────────────────────
	// Two parties ask for the same screenshot record: the BG prefetch in
	// TabManager and the park page itself. A slow first picture after a restart
	// or a discard can only be explained from ONE timeline covering both sides,
	// so every stamp below carries an ABSOLUTE Date.now() and a request id —
	// the page's own stamps (window.__tsParkTimeline) use the same base.
	// Tracing is OFF by default and fully flag-gated (buffer AND console):
	//   globalThis.__tsTraceScreen = true; globalThis.__tsScreenTimeline = []
	// must be evaluated in the SW context BEFORE the requests to be traced.
	// The puppeteer probe (test/puppeteer/probes/park-switch-latency-probe.ts)
	// does exactly that. In production the flag is never set, so trace() is a
	// no-op: no buffer, no console output, no behavior change. Details:
	// docs/TRACE_DIAGNOSTICS.md.
	// This is a synchronous flag on purpose: no storage round-trip may sit on
	// the path being measured.
	private static traceReqId = 0;

	// Upper bound for the late-path ring buffer per SW lifetime.
	// Bounded so a long-lived worker cannot grow it; one entry per mark.
	private static TRACE_BUFFER_MAX = 500;

	/** Master switch for late-path tracing (see docs/TRACE_DIAGNOSTICS.md). */
	static isTraceOn(): boolean {
		return typeof globalThis !== 'undefined' && (globalThis as any).__tsTraceScreen === true;
	}

	/**
	 * Records one late-path event. No-op unless the master flag
	 * `globalThis.__tsTraceScreen === true` was set BEFORE the traced requests —
	 * by the puppeteer probe or manually from DevTools (chrome://serviceworker-
	 * internals → Inspect). When enabled, marks land in a bounded ring buffer
	 * `globalThis.__tsScreenTimeline` AND are echoed to the console.
	 * @param at absolute Date.now() of the event (captured by the caller, so the
	 *           stamp is not delayed by the logging machinery itself)
	 */
	static trace(mark: string, at: number, extra?: Record<string, unknown>): void {
		if (!ScreenshotController.isTraceOn())
			return;
		const g: any = globalThis;
		let timeline = g.__tsScreenTimeline;
		if (!Array.isArray(timeline))
			timeline = g.__tsScreenTimeline = [];
		if (timeline.length >= ScreenshotController.TRACE_BUFFER_MAX)
			timeline.shift();
		timeline.push({ mark: mark, at: at, ...(extra ?? {}) });
		console.log(`[SCR:LATE] at=${at} ${mark}${extra != null ? ' ' + JSON.stringify(extra) : ''}`);
	}

	/**
	 * True when a getScreenCache entry belongs to this (tab, session) request.
	 * Loose equality is intentional — park.ts passes string URL params while
	 * TabManager may cache numbers (the request itself compares with == as well).
	 * Used by the BG prefetch before storing its answer: a callback that lands in
	 * a REPLACED entry (another tab's prefetch) must drop the answer instead of
	 * writing it into that entry.
	 */
	static cacheEntryOwnedBy(cacheEntry, tabId, sessionId): boolean {
		return cacheEntry != null && cacheEntry.sessionId == sessionId && cacheEntry.tabId == tabId;
	}

	/**
	 * Human-readable cache state for a (tab, session) request.
	 */
	private static describeCache(id, sessionId): string {
		if (getScreenCache == null)
			return 'none';
		if (ScreenshotController.cacheEntryOwnedBy(getScreenCache, id, sessionId))
			return getScreenCache.screen == null ? 'same-key-pending' : 'same-key-ready';
		return 'other-key';
	}

	static isScreenExist(tabId: number, sessionId, callback) {

		//tabId = tabManager.findReplacedTabId(tabId);

		if (sessionId == null)
			sessionId = TSSessionId;

		database.queryIndexCount(
			{
				IDB:
					{
						// @ts-ignore
						table: SCREENS_DB_NAME,
						index: 'PK'
					},
				WebSQL:
					{
						//query: 'select count(*) from screens where id = ? and sessionId = ?'
					},
				params: [typeof tabId === 'string' ? parseInt(tabId) : tabId, parseInt(sessionId)]
			},
			callback
		);
	}

	static async getScreen(id, sessionId, callback, retryCount = 0) {
		const MAX_RETRIES = 3;
		const RETRY_TIMEOUT = 5000; // 5 seconds

		// Late-path trace context for THIS request: `req` separates the BG
		// prefetch from the park page's own request in a single timeline.
		const traceReq = ++ScreenshotController.traceReqId;
		const traceKey = String(sessionId) + ':' + String(id);
		const trace = (mark: string, extra?: Record<string, unknown>) =>
			ScreenshotController.trace(mark, Date.now(), { req: traceReq, key: traceKey, ...extra });
		trace('getScreen:enter', {
			tid: id,
			sid: sessionId,
			retry: retryCount,
			cache: ScreenshotController.describeCache(id, sessionId),
		});

		//id = tabManager.findReplacedTabId(id);

		if (debugScreenCache)
			console.log('getScreen called for tabId: ' + id, Date.now());

		// Issue #68 (cold start): getScreen can now be invoked by the early
		// listener before the settings-init chain assigns the `settings` global.
		// Guard instead of throwing: assume screenshots are enabled until the
		// settings store is ready (a screenshot wrongly shown is recoverable by
		// the next capture; a thrown TypeError here means no response at all).
		if (typeof settings !== 'undefined' && settings != null) {
			// settings.get() hits the settings store on every request — its cost
			// belongs on the late path, so it is timed explicitly.
			const tSettings = Date.now();
			const screenshotsEnabled = await settings.get('screenshotsEnabled');
			trace('getScreen:settings', { ms: Date.now() - tSettings, on: Boolean(screenshotsEnabled) });
			if (!screenshotsEnabled) {
				trace('getScreen:disabled->null');
				callback(null); // Return null when screenshots are disabled
				return;
			}
		}

		if (database == null || database.isInitialized() != true) {
			if (retryCount >= MAX_RETRIES) {
				trace('getScreen:db-never-init->null', { retry: retryCount });
				console.error('getScreen DB initialization failed after max retries for tabId:', id);
				callback(null);
				return;
			}

			// A cold-started service worker opens IndexedDB lazily: this wait is
			// one of the candidates for the late picture, hence the trace.
			trace('getScreen:db-not-init-wait', { retry: retryCount, waitMs: RETRY_TIMEOUT });
			console.log('getScreen DB is not initialized yet waiting...: ' + id, Date.now(), 'retry:', retryCount);

			const timeoutId = setTimeout(() => {
				trace('getScreen:db-init-timeout->retry', { retry: retryCount });
				console.warn('getScreen DB initialization timeout for tabId:', id, 'retry:', retryCount);
				void ScreenshotController.getScreen(id, sessionId, callback, retryCount + 1);
			}, RETRY_TIMEOUT);

			database.getInitializedPromise().then(function() {
				clearTimeout(timeoutId);
				trace('getScreen:db-init-resolved', { retry: retryCount });
				void ScreenshotController.getScreen(id, sessionId, callback, retryCount);
			}).catch(function(error) {
				clearTimeout(timeoutId);
				trace('getScreen:db-init-rejected', { retry: retryCount });
				console.error('getScreen DB initialization error for tabId:', id, 'error:', error, 'retry:', retryCount);
				void ScreenshotController.getScreen(id, sessionId, callback, retryCount + 1);
			});
			return;
		}

		if (sessionId == null) {
			sessionId = TSSessionId;
		}

		if (getScreenCache != null) {
			if (getScreenCache.sessionId == sessionId && getScreenCache.tabId == id) {
				// Check if cache is still being initialized (screen is null) to avoid deadlock
				if (getScreenCache.screen == null) {
					trace('getScreen:cache-pending->own-db-read');
					if (debugScreenCache)
						console.log('Cache is still initializing, skipping to avoid deadlock');
				} else {
					try {
						const tCacheWait = Date.now();
						await getScreenCache.getScreenPromise;
						trace('getScreen:cache-ready', {
							waitMs: Date.now() - tCacheWait,
							bytes: getScreenCache.screen != null ? getScreenCache.screen.length : 0,
						});

						if (debugScreenCache)
							console.log('getScreen then handler added');
						// Issue #68: zoomFactor is persisted with the screenshot record;
						// legacy records (pre-fix) have no field → undefined (park.ts falls back to TabInfo.zoomFactor).
						callback(getScreenCache.screen, getScreenCache.pixRat, getScreenCache.zoomFactor);
						getScreenCache = null;
						trace('getScreen:answered-from-cache');
						if (debugScreenCache)
							console.log('Screen got from cache!!');
						return;
					} catch (e) {
						trace('getScreen:cache-promise-failed->own-db-read');
						getScreenCache = null;
						if (debugScreenCache)
							console.error('getScreen cache promise failed:', e);
					}
				}
			} else {
				trace('getScreen:cache-mismatch->cleared', {
					cacheTid: getScreenCache.tabId,
					cacheSid: getScreenCache.sessionId,
				});
				getScreenCache = null;
			}
		}

		const tDbRead = Date.now();
		trace('getScreen:dbRead-start');
		database.queryIndex(
			{
				IDB:
					{
						// @ts-ignore
						table: SCREENS_DB_NAME,
						index: 'PK'
					},
				WebSQL:
					{
						/*query: 'select screen from screens where id = ? and sessionId = ?'*/
					},
				params: [parseInt(id), parseInt(sessionId)]
			},
			function(fields) {
				trace('getScreen:dbRead-done', {
					ms: Date.now() - tDbRead,
					found: fields != null,
					bytes: fields != null && fields['screen'] != null ? fields['screen'].length : 0,
				});
				if (fields == null) {
					callback(null);
					trace('getScreen:answered-null');
					return;
				}

				if (debugScreenCache)
					console.log('getScreen result: ', Date.now());
				// Issue #68: zoomFactor is persisted with the screenshot record;
				// legacy records (pre-fix) have no field → undefined (park.ts falls back to TabInfo.zoomFactor).
				callback(fields['screen'], fields['pixRat'] || 1, fields['zoomFactor']);
				trace('getScreen:answered-from-db', {
					bytes: fields['screen'] != null ? fields['screen'].length : 0,
					pixRat: fields['pixRat'] || 1,
					zoom: fields['zoomFactor'],
				});
			}
		);
	}

	static async addScreen(id: number | string, screen: string, devicePixelRatio: number, date?: Date, zoomFactor?: number): Promise<void> {

		// Null-guarded: the debug log used to dereference .length unconditionally
		// and throw for a null capture (screenshots disabled mid-flight).
		const screenBytes = screen == null ? 0 : screen.length;
		if (ScreenshotController.debug)
			console.warn(`addScreen(${id}, ${screenBytes}b, ${devicePixelRatio}pr, zoom=${zoomFactor})`);

		if (screen != null) {
			if (devicePixelRatio == null) {
				console.warn('addScreen(): devicePixelRatio is null!!!');
			}

			const metadata =
				{
					'id': typeof id === 'string' ? parseInt(id) : id,
					'sessionId': TSSessionId,
					'added_on': date ? date : new Date(),
					'screen': screen,
					'pixRat': devicePixelRatio,
					// Issue #68: store the tab zoom WITH the screenshot so it survives
					// a browser restart even when tabInfos persistence missed the tick.
					// devicePixelRatio includes the zoom, so cssScale() needs the zoom
					// factor to compensate it (scale = 1/pixRat * zoomFactor).
					// Omitted when unknown → legacy record shape, zoom undefined on read.
					...(zoomFactor != null ? {zoomFactor: zoomFactor} : {})
				};

			await database.putV2([
					{
						IDB:
							{
								// @ts-ignore
								table: SCREENS_DB_NAME,
								data: metadata
							}
					}/*,
					{
						IDB:
							{
								table: SCREENS_BINARY_DB_NAME,
								key: parseInt(id) + '|' + TSSessionId,
								data: atob(screen.substr(23))
							}
					}*/
				]
			);
		}
	}
}

if (typeof module != 'undefined')
	module.exports = {
		ScreenshotController,
	}