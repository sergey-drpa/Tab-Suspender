// debugScreenCache is declared globally

// eslint-disable-next-line @typescript-eslint/no-unused-vars
class ScreenshotController {

	private static debug = false;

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

		//id = tabManager.findReplacedTabId(id);

		if (debugScreenCache)
			console.log('getScreen called for tabId: ' + id, Date.now());

		// Issue #68 (cold start): getScreen can now be invoked by the early
		// listener before the settings-init chain assigns the `settings` global.
		// Guard instead of throwing: assume screenshots are enabled until the
		// settings store is ready (a screenshot wrongly shown is recoverable by
		// the next capture; a thrown TypeError here means no response at all).
		if (typeof settings !== 'undefined' && settings != null) {
			if (!(await settings.get('screenshotsEnabled'))) {
				callback(null); // Return null when screenshots are disabled
				return;
			}
		}

		if (database == null || database.isInitialized() != true) {
			if (retryCount >= MAX_RETRIES) {
				console.error('getScreen DB initialization failed after max retries for tabId:', id);
				callback(null);
				return;
			}

			console.log('getScreen DB is not initialized yet waiting...: ' + id, Date.now(), 'retry:', retryCount);

			const timeoutId = setTimeout(() => {
				console.warn('getScreen DB initialization timeout for tabId:', id, 'retry:', retryCount);
				void ScreenshotController.getScreen(id, sessionId, callback, retryCount + 1);
			}, RETRY_TIMEOUT);

			database.getInitializedPromise().then(function() {
				clearTimeout(timeoutId);
				void ScreenshotController.getScreen(id, sessionId, callback, retryCount);
			}).catch(function(error) {
				clearTimeout(timeoutId);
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
					if (debugScreenCache)
						console.log('Cache is still initializing, skipping to avoid deadlock');
				} else {
					try {
						await getScreenCache.getScreenPromise;

						if (debugScreenCache)
							console.log('getScreen then handler added');
						// Issue #68: zoomFactor is persisted with the screenshot record;
						// legacy records (pre-fix) have no field → undefined (park.ts falls back to TabInfo.zoomFactor).
						callback(getScreenCache.screen, getScreenCache.pixRat, getScreenCache.zoomFactor);
						getScreenCache = null;
						if (debugScreenCache)
							console.log('Screen got from cache!!');
						return;
					} catch (e) {
						getScreenCache = null;
						if (debugScreenCache)
							console.error('getScreen cache promise failed:', e);
					}
				}
			} else
				getScreenCache = null;
		}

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
				if (fields == null) {
					callback(null);
					return;
				}

				if (debugScreenCache)
					console.log('getScreen result: ', Date.now());
				// Issue #68: zoomFactor is persisted with the screenshot record;
				// legacy records (pre-fix) have no field → undefined (park.ts falls back to TabInfo.zoomFactor).
				callback(fields['screen'], fields['pixRat'] || 1, fields['zoomFactor']);
			}
		);
	}

	static async addScreen(id: number | string, screen: string, devicePixelRatio: number, date?: Date, zoomFactor?: number): Promise<void> {

		if (ScreenshotController.debug)
			console.warn(`addScreen(${id}, ${screen.length}b, ${devicePixelRatio}pr, zoom=${zoomFactor})`);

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