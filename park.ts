/*
 * Copyright (c) 2015 Sergey Zadorozhniy. The content presented herein may not, under any circumstances,
 * be reproduced in whole or in any part or form without written permission from Sergey Zadorozhniy.
 * Zadorozhniy.Sergey@gmail.com
 */
'use strict';

void (async ()=>{
// eslint-disable-next-line no-redeclare
const DEBUG = true;
const debugPerformance = true;

// Issue #68 (cold start): first-paint budgets. The screen budget is the Issue #27
// timeout (unchanged); park data gets a slightly longer one, and if it misses, the
// page paints degraded (text-only) and upgrades itself when the answer arrives.
const SCREEN_FIRST_PAINT_TIMEOUT_MS = 2500;
const PARK_DATA_FIRST_PAINT_TIMEOUT_MS = 3000;
const BG_NOT_READY_RETRY_DELAY_MS = 1500;

if (debugPerformance) {
	console.log('Compiled inside: ', Date.now());
	console.time('Load time...');
}

//const urlParamChache = {};
let backProcessed = false;
let title;
let favicon;
let link;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
let secondTime = false;
let restoreEvent = 'hover';
let reloadTabOnRestore = false;
let tabIconOpacityChange = false;
let tabIconStatusVisualize = false;
let tabId;
let targetUrl;
let bgScreen = null; /* TEMPORARLY VARDON'T FORGGOT TO CLEAN AFTER DRAW! */
let screenshotDevicePixelRatio;
// Issue #68 (cold start): state of the non-blocking first paint. The page is
// painted as soon as an answer is available; a late answer only upgrades the
// page that is already on screen (refreshParkPage).
let firstPaintDone = false;
let parkDataApplied = false;
let bgNotReadyRetryDone = false;
let screenState = null; /* last applied [TS:getScreen] answer */
// Issue #68: zoom persisted WITH the screenshot record (survives browser restart).
// Takes priority over globalParkData.tabInfo.zoomFactor (volatile, lost on restart).
let screenshotZoomFactor;
let isTabMarkedForUnsuspend = false;
let parkedUrl;
let restoredFromStorage = false;
let isGrouped = false;
let screenPromise;
let faviconDrawed;
let globalParkData: ParkPageDataBGResponse;

const url: URL = new URL(window.location.href);
const searchParams: URLSearchParams = url.searchParams;

const loaded = new Promise<void>((resolve) => {
	window.addEventListener('load', () => {
		if (debugPerformance)
			console.log('onload: ', Date.now());

		resolve();
	});
});

let DOMContentLoaded;
// @ts-expect-error
window.domLoadedPromise = new Promise<void>((resolve) => {
	document.addEventListener('DOMContentLoaded', () => {
		if(DOMContentLoaded) return;
		DOMContentLoaded = true;

		if (debugPerformance)
			console.log('onDOMContentLoaded: ', Date.now());

		try {
			createTitleAndIcon();
			applysUserDisplayHeight(window.innerHeight);
			// eslint-disable-next-line no-empty,@typescript-eslint/no-unused-vars
		} catch (e) {
		}

		resolve();
	}, true);
});



if (debugPerformance)
	console.log('getBackgroundPage: ', Date.now());

// Fix for Issue #27: Utility function for Promise with timeout
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	// Track settlement so the timeout warn below is only printed when the
	// fallback ACTUALLY won the race — a warn after a successful answer makes
	// real timeouts indistinguishable from noise in the logs.
	let settled = false;
	void promise.then(() => { settled = true; }, () => { settled = true; });
	return Promise.race([
		promise,
		new Promise<T>((resolve) => setTimeout(() => {
			if (DEBUG && !settled)
				console.warn(`Promise timed out after ${ms}ms, using fallback`);
			resolve(fallback);
		}, ms))
	]);
}

try {

	tabId = searchParams.get('tabId');

	// Issue #68 (cold start): BOTH park-page requests are NON-BLOCKING.
	// A restored tab is painted as soon as an answer is available; a late answer
	// only upgrades the page that is already on screen. Previously the page
	// awaited [TS:dataForParkPage] with no budget at all, so a tab restored right
	// after a browser restart could stay blank until the (slow) service-worker
	// settings-init chain answered — and then degraded to text-only for good.
	const sessionIdParam = searchParams.get('sessionId');
	const getScreenRequest = chrome.runtime.sendMessage({ method: '[TS:getScreen]', tabId, sessionId: sessionIdParam });
	const parkDataRequest = chrome.runtime.sendMessage({ method: '[TS:dataForParkPage]', tabId, sessionId: sessionIdParam });

	// Fix for Issue #27: 2.5-second budget for the FIRST paint (unchanged).
	screenPromise = withTimeout(getScreenRequest, SCREEN_FIRST_PAINT_TIMEOUT_MS, { scr: null, pixRat: null });

	// A screenshot that arrives AFTER the first paint must still be applied —
	// otherwise it was lost until a manual page reload. If it arrived earlier,
	// continueCheck's drawContent already covers it: refreshing here would run
	// drawContent twice and restart the (deferred) JPEG decode of a hidden tab.
	void getScreenRequest.then((res) => {
		if (applyScreenState(res) && firstPaintDone)
			refreshParkPage();
	}).catch(console.error);

	let parkData: ParkPageDataBGResponse = null;
	try {
		parkData = await withTimeout(parkDataRequest, PARK_DATA_FIRST_PAINT_TIMEOUT_MS, null);
	} catch (e) {
		console.error('parkData request failed:', e);
	}

	const parkDataIsLate = parkData == null || isBgNotReady(parkData);
	if (parkDataIsLate) {
		console.warn(`parkData unavailable within ${PARK_DATA_FIRST_PAINT_TIMEOUT_MS} ms — painting degraded page, late answer upgrades it`);
		parkData = <ParkPageDataBGResponse>{};
	}
	parkDataApplied = !parkDataIsLate;
	globalParkData = parkData;

	if (parkDataIsLate) {
		// The answer arrives later (including {error:'bgNotReady'} from the early
		// listener): one non-blocking retry, then upgrade the painted page.
		void parkDataRequest.then((late) => applyLateParkData(late)).catch(applyLateParkDataFailure);
	}

		// @ts-expect-error
		window.domLoadedPromise.then(() => {

			try {

				if(DEBUG) {
					console.log('bgpage.getStartDiscarted(): ', parkData.startDiscarded);
				}

				if (parkData.startDiscarded == true) {
					if ((Date.now() - parkData.startAt) < 15000) {
						if(DEBUG) {
							console.log('(new Date().getTime() - bgpage.getStartedAt()) < 15000: ', (Date.now() - parkData.startAt) < 15000);
						}
						if (parkData.isFirstTimeTabDiscard) {
							if(DEBUG) {
								console.log('bgpage.isFirstTimeTabDiscard(tabId): ', parkData.isFirstTimeTabDiscard);
							}
							// Fix for Issue #27: Use chrome.tabs.query instead of deprecated chrome.tabs.getCurrent()
							chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
								const tab = tabs[0];
								if (!tab || tab.active === false) {
									if(DEBUG) {
										console.log('tab.active: ', tab?.active);
									}
									window.stop();
									chrome.runtime.sendMessage({ 'method': '[AutomaticTabCleaner:DiscardTab]' }).catch(console.error);
									return;
								} else
									continueCheck();
							});
						} else
							continueCheck();
					} else
						continueCheck();
				} else
					continueCheck();
			} catch (e) {
				console.error(e);

				applyRestoreButtonView(parkData);
				//setTimeout(() => { drawContent(bgpage);}, 0);
				drawContent(parkData);
				setTimeout(continueStart, 0);
			}

			/* CHECK IF TAB MARKED FOR UNSUSPEND */
			function continueCheck() {
				if (debugPerformance)
					console.log('Continue Check: ', Date.now());

				applyParkDataState(parkData);

				if (DEBUG)
					console.log('isTabMarkedForUnsuspend: ', isTabMarkedForUnsuspend);

				if (isTabMarkedForUnsuspend) {
					document.getElementById('resoteImg').style.display = 'none';
					document.getElementById('topRestore').style.display = 'none';
					setTimeout(continueStart, 0);
				} else {
					if (debugPerformance)
						console.log('Get Screen: ', Date.now());

					// First paint. Reaching here means the data answer (or its
					// first-paint placeholder) is already applied; the screen budget
					// is ≤ 2.5 s (Issue #27). A screen that misses this budget is
					// applied later by the late-answer handler (refreshParkPage).
					screenPromise.then((res) => {
						if (debugPerformance)
							console.log('Get Screen Loaded: ', Date.now());

						applyScreenState(res);
						if (screenState == null)
							console.error(new Error('Screen image is null!'));

						setTimeout(() => {
							drawContent(parkData);
							markFirstPaintDone();
						}, 0);
						//drawContent(bgpage);
						setTimeout(continueStart, 0);
					}).catch((e) => {
						console.error('screenPromise failed or timeout:', e);
						// Continue rendering page without screenshot
						setTimeout(() => {
							drawContent(parkData);
							markFirstPaintDone();
						}, 0);
						setTimeout(continueStart, 0);
					});

					createTitleAndIcon(true);
				}
			}
		});

		// @ts-expect-error
		window.domLoadedPromise = null;
	//}).catch(console.error);
} catch (e) {
	console.error(e);

	// @ts-expect-error
	window.domLoadedPromise.then(() => {
		applyRestoreButtonView();
		// Issue #68: keep even this degraded frame upgradeable — a late answer
		// (screenshot / park data) re-renders it instead of being lost.
		setTimeout(() => {
			drawContent(<ParkPageDataBGResponse>{});
			markFirstPaintDone();
		}, 0);
		setTimeout(continueStart, 0);
	});
}

function applysUserDisplayHeight(height) {
	const restoreImg = document.getElementById('resoteImg');

	if(DEBUG) {
		console.log('DisplayHeight: ', height);
	}
	if (height != null) {
		if (height <= 600) {
			// @ts-expect-error
			restoreImg.width = '128';
			// @ts-expect-error
			restoreImg.height = '128';
			restoreImg.classList.add('h600');
		} else if (height <= 800) {
			// @ts-expect-error
			restoreImg.width = '160';
			// @ts-expect-error
			restoreImg.height = '160';
			restoreImg.classList.add('h800');
		} else if (height <= 1024) {
			// @ts-expect-error
			restoreImg.width = '196';
			// @ts-expect-error
			restoreImg.height = '196';
			restoreImg.classList.add('h1024');
		}
	}

	restoreImg.classList.remove('wait-for-render');
}

function applyRestoreButtonView(parkData?, restoreButtonView?) {
	restoreButtonView = restoreButtonView ? restoreButtonView : (parkData ? parkData.restoreButtonView : null);

	const screen = document.getElementById('screen');
	const resroreImg = document.getElementById('resoteImg');

	const initOriginalUrlBlock = () => {
		/* Native Url Block */
		document.body.classList.add('always-visible');
		document.getElementById('nativeUrlSpan').onclick /*= document.getElementById('nativeUrl').onclick*/ = () => {
			window.getSelection().selectAllChildren(document.getElementById('nativeUrlSpan'));
		};
	};

	if (restoreButtonView == null || restoreButtonView === 'roundIcon') {
		resroreImg.style.display = 'block';
		resroreImg.style.opacity = null;
		document.getElementById('topRestore').style.display = 'none';

		initOriginalUrlBlock();

		resroreImg.onmouseover = () => {
			if (restoreEvent === 'hover') {
				goBack();
				resroreImg.className = 'restore inprogress';
				screen.classList.add('inprogress');
			}
		};

		resroreImg.onclick = () => {
			if (restoreEvent === 'click') {
				goBack();
				resroreImg.className = 'restore inprogress';
				screen.classList.add('inprogress');
			}
		};
	} else if (restoreButtonView === 'topBar') {
		resroreImg.style.display = 'none';
		document.getElementById('topRestore').style.display = 'block';

		document.getElementById('topRestore').onclick = () => {
			goBack();
			document.getElementById('topRestore').className = 'topRestore inprogress';
			screen.classList.add('inprogress');
		};
	} else if (restoreButtonView === 'noIcon') {
		resroreImg.style.display = 'none';
		document.getElementById('topRestore').style.display = 'none';

		initOriginalUrlBlock();
	}

	document.getElementById('screenDiv').onclick = () => {
		goBack();
		resroreImg.className = 'restore inprogress';
		screen.classList.add('inprogress');
	};
}

function applyBackground(color) {
	document.body.style.background = color;
}

function applysSreenshotCssStyle(cssText) {
	// Issue #68: degraded first paint has no park data (and therefore no style).
	if (cssText == null)
		return;

	const screenImgElement = document.getElementById('screen');
	screenImgElement.style.cssText = cssText;
	applyPixelRatio(screenImgElement);
}

function applyScreenshotsVisibility(screenshotsEnabled) {
	const screenImg = document.getElementById('screen');
	if (screenshotsEnabled) {
		// Show screenshots - remove no-screenshot class and show screen element
		document.body.classList.remove('no-screenshot');
		screenImg.style.display = '';
		document.getElementById('title_div').style.display = 'none';
		document.getElementById('nativeUrl').classList.remove('visible');
	} else {
		// Hide screenshots - add no-screenshot class and hide screen element
		document.body.classList.add('no-screenshot');
		screenImg.style.display = 'none';
		document.getElementById('title_div').style.display = 'block';
		document.getElementById('nativeUrl').classList.add('visible');
		// Update title and favicon if available
		if (title) {
			document.getElementById('title').textContent = title;
			// @ts-expect-error
			document.getElementById('title').href = new URLSearchParams(window.location.search).get('url');
		}
		if (favicon && favicon !== 'undefined' && favicon !== 'null') {
			// @ts-expect-error
			document.getElementById('favicon').src = favicon;
		}
	}
}

function createTitleAndIcon(force?) {
	if(DEBUG) {
		console.log('createTitleAndIcon...');
	}

	// If force is true, reset faviconDrawed to allow regeneration
	if (force) {
		faviconDrawed = false;
	}

	if(faviconDrawed && !force)
		return;

	if (title == null)
		title = searchParams.get('title');
	if (document.title !== title)
		document.title = title;

	link = document.getElementById('faviconLink');

	if (link != null && !force)
		if (link.href != null && link.href.indexOf('img/icon16_off.png') === -1)
			return;

	if (link == null) {
		link = document.createElement('link');
		link.type = 'image/x-icon';
		link.rel = 'shortcut icon';
	}

	if (favicon == null || force) {
		generateFaviconUri(searchParams.get('icon'/*, false*/), (proccesedIcon) => {
			favicon = proccesedIcon;
			link.href = proccesedIcon;
			if (link.id !== 'faviconLink') {
				link.id = 'faviconLink';
				document.getElementsByTagName('head')[0].appendChild(link);
			}

			// Update page favicon element if in no-screenshot mode
			const faviconElement = document.getElementById('favicon');
			if (faviconElement && proccesedIcon && proccesedIcon !== 'undefined' && proccesedIcon !== 'null') {
				// @ts-expect-error
				faviconElement.src = proccesedIcon;
			}
		});
		faviconDrawed = true;
	} else {
		if (favicon != null) {
			link.href = favicon;
		}
	}
}

// eslint-disable-next-line no-redeclare
/*function parseUrlParam(name, doNotCache?) {
	let val;
	if ((val = urlParamChache[name]) != null)
		return val;

	let tmp = [];
	const parts = window.location.search.substr(1).split('&');

	for (let i = 0; i < parts.length; i++) {
		tmp = parts[i].split('=');
		if (tmp[0] === name) {
			if (doNotCache === true)
				return decodeURIComponent(tmp[1]);
			else
				return urlParamChache[name] = decodeURIComponent(tmp[1]);
		}
	}
}*/

function generateFaviconUri(url, callback) {
	if(DEBUG) {
		console.log('generateFaviconUri...');
	}
	const img = new Image();
	const onCorruptedUrlTimeout = setTimeout(()=>{img.onerror(null);}, 3000);
	img.onload = () => {
		clearTimeout(onCorruptedUrlTimeout);
		const canvas = window.document.createElement('canvas');
		canvas.width = img.width;
		canvas.height = img.height;
		const ctx = canvas.getContext('2d');
		if(tabIconOpacityChange){
			ctx.globalAlpha = 0.65;
		} else {
			ctx.globalAlpha = 1;
		}
		ctx.drawImage(img, 0, 0);
		if(DEBUG)
			console.log('tabIconStatusVisualize: ' + tabIconStatusVisualize);
		if (tabIconStatusVisualize) {
			drawWaterMark(canvas, ctx, img.width, callback);
		} else {
			callback(canvas.toDataURL());
		}
	};
	img.onerror = (e) => {
		clearTimeout(onCorruptedUrlTimeout);
		console.log('Loading Favicon Error', e);
		img.src = chrome.runtime.getURL('img/new_page.png');
	};
	img.src = (url && url !== 'undefined' && url !== 'null') ? url : chrome.runtime.getURL('img/new_page.png');

}

function drawWaterMark(canvas, ctx, width, callback) {
	if(DEBUG) {
		console.log('drawWaterMark...');
	}
	const img = new Image();
	if (width !== 64) {
		console.error('Unexpected: Favicon image != 64x64 -> ', width);
		callback(canvas.toDataURL());
		return;
	}
	img.onload = () => {
		ctx.globalAlpha = 0.65;

		ctx.drawImage(img, 49, 49);
		callback(canvas.toDataURL());
	};
	img.src = 'img/watermark/Circle_Blue_16_Brite_100.png';
}

function cssScale(): string {

	if (DEBUG) {
		console.log('screenshotDevicePixelRatio: ', screenshotDevicePixelRatio);
	}

	// Guard: if screenshotDevicePixelRatio is not set yet, use window.devicePixelRatio as fallback
	const pixelRatio = screenshotDevicePixelRatio ?? window.devicePixelRatio ?? 1;
	// Issue #68: prefer the zoom persisted WITH the screenshot record — it survives
	// a browser restart; the volatile tabInfo.zoomFactor (from parkData) is only a
	// fallback for the in-memory/live path.
	const zoomFactor = screenshotZoomFactor ?? globalParkData?.tabInfo?.zoomFactor;
	// Guard: undefined zoom (legacy record / parkData not delivered) must NOT
	// be treated as "no zoom" — only compensate when zoom != 1 is actually known.
	if ((pixelRatio != null && pixelRatio != 1) || (zoomFactor != null && zoomFactor != 1)) {
		let scale = 1 / pixelRatio;
		if (zoomFactor != null && zoomFactor != 1) {
			scale *= zoomFactor;
		}
		return 'scale(' + scale + ', ' + scale + ')';
	}
	return '';
}

function applyPixelRatio(screenImg) {

	try {
		screenImg.style.transform = cssScale();
	} catch (e) {
		console.error(e);
	}
}

// ── Issue #68 (cold start): non-blocking first paint ─────────────────────────
// Both park-page answers can arrive AFTER the page was already painted (late
// service-worker start). These helpers keep a single source of truth for the
// screenshot and re-render the page instead of leaving it degraded until a
// manual reload. Nothing here blocks: the page is painted first, upgraded later.

function isBgNotReady(data): boolean {
	return data != null && typeof data === 'object' && data.error === 'bgNotReady';
}

// Applies the [TS:getScreen] answer once (first paint or a late answer).
// Returns true only when it changed the state (so callers know to re-render).
function applyScreenState(res): boolean {
	if (res == null || res.scr == null)
		return false;
	if (screenState != null)
		return false; // already applied

	screenState = res;
	bgScreen = res.scr;
	screenshotDevicePixelRatio = res.pixRat ? res.pixRat : window.devicePixelRatio;
	// Issue #68: zoom persisted with the screenshot record (may be undefined
	// for legacy records — park.ts then falls back to tabInfo.zoomFactor).
	screenshotZoomFactor = res.zoomFactor;
	return true;
}

// Applies park data to the page state. Unlike a plain field-by-field assignment
// it never overwrites a working default with an absent value: a degraded first
// paint carries no data at all, and `restoreEvent = undefined` would silently
// disable the restore button.
function applyParkDataState(data) {
	if (data == null)
		return;

	parkedUrl = data.parkedUrl;
	restoredFromStorage = data.restoredFromStorage === true;
	isGrouped = data.isGrouped === true;
	if (data.isTabMarkedForUnsuspend != null)
		isTabMarkedForUnsuspend = data.isTabMarkedForUnsuspend;
	if (data.tabIconStatusVisualize != null)
		tabIconStatusVisualize = data.tabIconStatusVisualize;
	if (data.tabIconOpacityChange != null)
		tabIconOpacityChange = data.tabIconOpacityChange;
	if (data.restoreEvent != null)
		restoreEvent = data.restoreEvent;
	if (data.reloadTabOnRestore != null)
		reloadTabOnRestore = data.reloadTabOnRestore;
	if (data.screenshotCssStyle != null)
		applysSreenshotCssStyle(data.screenshotCssStyle);
}

function markFirstPaintDone() {
	// Flag only — no redraw here. At first-paint time the frame already reflects
	// the current state (drawContent just ran with the applied screen). Calling
	// refreshParkPage() from here used to run drawContent a SECOND time, which
	// re-assigns img.src (same dataURL) and restarts the JPEG decode. In a hidden
	// tab the decode is deferred, so the user paid it when SWITCHING to the
	// parked tab — up to ~1 s of blank park page before the picture appeared.
	firstPaintDone = true;
}

// Re-renders the already painted page from the current state (late screenshot or
// late park data). No-op until the first paint happened, so it can be called
// unconditionally from the late-answer handlers.
function refreshParkPage() {
	if (!firstPaintDone)
		return;
	if (screenState == null && !parkDataApplied)
		return; // nothing that could change the picture

	const data = globalParkData ?? <ParkPageDataBGResponse>{};
	const screenImg = <HTMLImageElement>document.getElementById('screen');

	// Drop the text-only mode of the previous frame: the screenshot may have
	// arrived after the first paint.
	document.body.classList.remove('no-screenshot');
	screenImg.style.display = '';

	// drawContent() nulls bgScreen at the end — restore it from screenState.
	bgScreen = screenState != null ? screenState.scr : null;

	drawContent(data);
	createTitleAndIcon(true);
}

function applyLateParkData(data) {
	if (data == null)
		return;

	if (isBgNotReady(data)) {
		// The early listener did not reach tabManager within its budget: exactly
		// one background retry. It never blocks the page — by now it is painted.
		if (bgNotReadyRetryDone)
			return;
		bgNotReadyRetryDone = true;
		setTimeout(() => {
			chrome.runtime.sendMessage({ method: '[TS:dataForParkPage]', tabId, sessionId: searchParams.get('sessionId') })
				.then((retry) => applyLateParkData(retry))
				.catch(applyLateParkDataFailure);
		}, BG_NOT_READY_RETRY_DELAY_MS);
		return;
	}

	if (parkDataApplied)
		return; // the in-budget path already applied this data

	parkDataApplied = true;
	globalParkData = data;
	applyParkDataState(data);
	refreshParkPage();
}

function applyLateParkDataFailure(e) {
	console.error('late parkData request failed:', e);
}

function drawContent(parkData) {
	if (debugPerformance)
		console.log('Draw Image started: ', Date.now());
	//createTitleAndIcon();
	const screenImg = document.getElementById('screen');

	screenImg.onload = () => {
		if (debugPerformance)
			console.log('Image finally showed: ', Date.now());

		applyRestoreButtonView(parkData);
		applyBackground('#' + parkData.parkBgColor);
	}
	screenImg.onerror = () => {
		applyRestoreButtonView(parkData);
		applyBackground('#' + parkData.parkBgColor);
	}

	applyPixelRatio(screenImg);

	if (bgScreen == null) {
		// Enhanced text-only mode when screenshots are disabled
		screenImg.style.display = 'none';
		document.body.classList.add('no-screenshot');
		document.getElementById('title').textContent = title;
		// @ts-expect-error
		document.getElementById('title').href = searchParams.get('url');
		if (favicon && favicon !== 'undefined' && favicon !== 'null') {
			// @ts-expect-error
			document.getElementById('favicon').src = favicon;
		}
		document.getElementById('title_div').style.display = 'block';
		document.getElementById('nativeUrl').classList.add('visible');

		screenImg.onerror(null);
	// @ts-expect-error HTMLElement lacks .src in the DOM lib typing used here
	} else if (screenImg.src !== bgScreen) {
		// Issue #68 perf: re-assigning the same dataURL restarts the image load and
		// its JPEG decode — in a hidden tab the decode is deferred to the first
		// visible frame, which the user then sees as a blank park page on switch.
		// @ts-expect-error
		screenImg.src = bgScreen;
	}

	/* TODO: add dynamic restoreImg resize */

	bgScreen = null;
	// Don't null out favicon here - it's still being used by generateFaviconUri callback
	// favicon = null;

	if (debugPerformance) {
		console.log('Complete!!!: ', Date.now());
		console.timeEnd('Load time...');
	}
}

function continueStart() {
	if (isTabMarkedForUnsuspend) {
		if (DEBUG)
			console.log('Prepare to go Back!');

		goBack({ force: true });

		return;
	}

	/****
	 * TODO: Looks like document.readyState === "complete" != window.addEventListener('load'
	 */
	if(DEBUG) {
		console.log('Waiting for Page load...', Date.now());
	}
	loaded.then(()=>{
		if(DEBUG) {
			console.log('Page Already loaded');
		}
		startEX();
	}).catch(console.error);
}

chrome.runtime.onMessage.addListener((message) => {

	if (message.method === '[AutomaticTabCleaner:RestoreMessage]') {
		if (message.anyWay)
			goBack();
		else {
			// Match if either current ID or origin ID matches
			// (logic lives in modules/TabMatchUtil.ts — single source of truth shared with unit tests)
			if (isRestoreMessageMatch(tabId, message.tab && message.tab.id, message.originRefId)) {
				goBack();
			}
		}
	} else if (message.method === '[AutomaticTabCleaner:UpdateTabsSettings]') {
		loaded.then(() => {
			if (message.restoreEvent != null)
				restoreEvent = message.restoreEvent;

			if (message.reloadTabOnRestore != null)
				reloadTabOnRestore = message.reloadTabOnRestore;

			if (message.parkBgColor != null)
				applyBackground('#' + message.parkBgColor);

			if (message.screenshotCssStyle != null)
				applysSreenshotCssStyle(message.screenshotCssStyle);

			if (message.restoreButtonView != null)
				applyRestoreButtonView(null, message.restoreButtonView);

			if (message.tabIconStatusVisualize != null) {
				tabIconStatusVisualize = message.tabIconStatusVisualize;
				createTitleAndIcon(true);
			}

			if (message.screenshotsEnabled != null) {
				applyScreenshotsVisibility(message.screenshotsEnabled);
			}
		}).catch(console.error);
	} else if (message.method === '[AutomaticTabCleaner:DrawAddPageToWhiteListDialog]') {
		// @ts-expect-error
		drawAddPageToWhiteListDialog();
	} else if (message.method === '[AutomaticTabCleaner:hideDialogRequetToTab]') {
		document.getElementById('ATCSDialogiFrame').parentElement.removeChild(document.getElementById('ATCSDialogiFrame'));
		document.getElementById('screen').style.filter = '';
		window.focus();

		if (message.options && message.options.goBack)
			goBack();
		else
			showNativeUrl();
	}
});

function startEX() {
	if (debugPerformance)
		console.log('Start begun...!', Date.now());
	favicon = null;

	// eslint-disable-next-line no-unused-vars
	secondTime = isSecondTime();

	document.getElementById('title').onclick =
		document.getElementById('titleImg').onclick = () => {
			goBack();
			return false;
		};

	let url = searchParams.get('url');
	const title = searchParams.get('title');

	if (url.indexOf('http://') === 0)
		url = url.substr(7);
	if (url.indexOf('https://') === 0)
		url = url.substr(8);

	const nativeUrlSpan = document.getElementById('nativeUrlSpan');
	nativeUrlSpan.innerText = url;
	nativeUrlSpan.title = `Title: "${title}"`;

	initNativeUrlAnimation();
}

function isInvalidRestoreUrl(url: string | null | undefined): boolean {
	if (url == null || url === '')
		return true;
	const lower = url.toLowerCase();
	return lower === 'about:blank'
		|| lower === 'about:newtab'
		|| lower === 'chrome://newtab/'
		|| lower.startsWith('chrome://newtab');
}

function goBack(options?) {

	targetUrl = searchParams.get('url');

	// Issue #4: defensive fallback when the park.html URL lost its original URL.
	if (isInvalidRestoreUrl(targetUrl)) {
		targetUrl = globalParkData?.parkedUrl || null;
	}
	if (isInvalidRestoreUrl(targetUrl)) {
		targetUrl = globalParkData?.tabInfo?.lstCapUrl || null;
	}
	if (isInvalidRestoreUrl(targetUrl)) {
		console.error('[park.ts] No valid restore URL available, aborting navigation');
		return;
	}

	chrome.runtime.sendMessage({
		'method': '[AutomaticTabCleaner:TabUnsuspended]',
		'targetTabId': tabId,
		'url': targetUrl
	}).catch(console.error);

	if (!backProcessed || options != null && options.force === true) {
		// Fix for Issue #27: Set backProcessed BEFORE navigation attempt
		// This prevents race conditions but allows retry on failure
		backProcessed = true;

		// Issue #4: Chrome has a bug where grouped parked tabs' URLs get
		// replaced with about:blank on session restore. After restart, bfcache
		// is GONE and Chrome reconstructs the tab history as
		// [about:blank, ..., park.html], so history.go(-1) from park.html lands
		// on about:blank — not the original URL. This caused a loop:
		// goBack → about:blank → onUpdated revert → park.html → goBack → ...
		//
		// For GROUPED tabs (isGrouped === true), always navigate directly to
		// the original URL via window.location.replace. For non-grouped tabs,
		// keep the old historyFallback (history.go(-1)) behavior to preserve
		// bfcache and the Back button history.
		if (isGrouped) {
			if (DEBUG)
				console.log('Reload (grouped, history.length=' + window.history.length + ')');
			window.location.replace(targetUrl);
		} else if (reloadTabOnRestore === false &&
			!isFromHistory() &&
			parkedUrl != null &&
			!restoredFromStorage &&
			window.history.length > 2) {
			if (DEBUG)
				console.log('Back');
			historyFallback(targetUrl);
		} else {
			if (DEBUG)
				console.log('Reload (history.length=' + window.history.length + ', restoredFromStorage=' + restoredFromStorage + ')');
			window.location.replace(targetUrl);
		}
	}
}

function historyFallback(fallbackUrl) {
	let hasHistory = false;
	let navigationAttempted = false;

	window.onbeforeunload = () => {
		hasHistory = true;
	};

	window.history.go(-1);

	if(DEBUG) {
		setInterval(() => {
			console.log('hasHistory: ' + hasHistory);
		}, 100);
	}

	// Fix for Issue #27: Increased timeout from 500ms to 1500ms for slower systems
	setTimeout(() => {
		if (!hasHistory && !navigationAttempted) {
			navigationAttempted = true;
			window.location.assign(fallbackUrl);
			if (DEBUG)
				console.log('Force Back 1500ms!!!');
		}
	}, 1500);
}

// @ts-expect-error
window.startEX = startEX;


function isSecondTime() {
	const indexOfNumberSymbol = window.location.href.lastIndexOf('#');
	if (indexOfNumberSymbol != -1)
		if (location.href.substring(indexOfNumberSymbol) == '#secondTime')
			return true;
	return false;
}

function isFromHistory() {
	const indexOfNumberSymbol = window.location.href.lastIndexOf('#');
	if (indexOfNumberSymbol != -1)
		if (location.href.substring(indexOfNumberSymbol) == '#fromHistory')
			return true;
	return false;
}

let nativeUrlVisible = false;
let nativeUrlTimer = null;
let nativeUrlTimerClose = null;
let nativeUrlTimerCloseAfterTimeout = null;
let nativeUrlPosition;
let nativeUrlElement;
let nativeUrlElementHover = false;


let showNativeUrl;
let hideNativeUrl;

function initNativeUrlAnimation() {

	if (nativeUrlElement != null)
		return;

	const newNativeUrlElement = document.getElementById('nativeUrl');

	if (newNativeUrlElement == null)
		return;


	newNativeUrlElement.onmouseover = () => {
		nativeUrlElementHover = true;
		if (nativeUrlTimerCloseAfterTimeout)
			clearTimeout(nativeUrlTimerCloseAfterTimeout);
	};

	newNativeUrlElement.onmouseout = (event) => {
		if (event) {
			// @ts-expect-error
			const e = event.toElement || event.relatedTarget;
			if (e) {
				if ((e.parentNode == this || (e.parentNode != null && e.parentNode.parentNode == this) || e == this))
					return;
			}
		}

		nativeUrlElementHover = false;
		if (nativeUrlTimerCloseAfterTimeout)
			clearTimeout(nativeUrlTimerCloseAfterTimeout);

		nativeUrlTimerCloseAfterTimeout = setTimeout(() => {
			hideNativeUrl();
		}, 5000);
	};


	hideNativeUrl = () => {
		if (nativeUrlVisible != true)
			return;

		nativeUrlTimer = null;

		nativeUrlTimerClose = setInterval(() => {
			newNativeUrlElement.style.top = --nativeUrlPosition + 'px';
			if (nativeUrlPosition <= -27) {
				nativeUrlVisible = false;
				clearInterval(nativeUrlTimerClose);
				nativeUrlTimerClose = null;
			}
		}, 10);
	};

	showNativeUrl = (options) => {
		if (!options || !options.permanent)
			clearTimeout(nativeUrlTimerCloseAfterTimeout);
		nativeUrlTimerCloseAfterTimeout = null;

		if (!options || !options.permanent)
			hideNativeUrl();

		if (nativeUrlVisible != true && nativeUrlTimer == null) {
			window.getSelection().selectAllChildren(document.getElementById('nativeUrlSpan'));

			nativeUrlPosition = -27;
			nativeUrlTimer = setInterval(() => {
				newNativeUrlElement.style.top = ++nativeUrlPosition + 'px';

				if (nativeUrlPosition >= 0) {
					nativeUrlVisible = true;
					clearInterval(nativeUrlTimer);

					if (nativeUrlTimerCloseAfterTimeout)
						clearTimeout(nativeUrlTimerCloseAfterTimeout);
					if (!options || !options.permanent)
						nativeUrlTimerCloseAfterTimeout = setTimeout(() => {
							if (!nativeUrlElementHover)
								hideNativeUrl();
						}, 5000);
				}
			}, 9);
		}
	};

	document.getElementById('nativeUrlButton').onclick = showNativeUrl;


	const loadJsCssFile = (filename, filetype) => {
		return new Promise<void>((resolve, reject) => {
			let fileRef;
			if (filetype === "js") { //if filename is a external JavaScript file
				fileRef = document.createElement('script')
				fileRef.setAttribute("type", "text/javascript")
				fileRef.setAttribute("src", filename);
				fileRef.onload = () => {
					resolve();
				};
			} else if (filetype === "css") { //if filename is an external CSS file
				fileRef = document.createElement("link")
				fileRef.setAttribute("rel", "stylesheet")
				fileRef.setAttribute("type", "text/css")
				fileRef.setAttribute("href", filename);
				fileRef.onload = () => {
					resolve();
				};
			}
			if (typeof fileRef != "undefined")
				document.getElementsByTagName("head")[0].appendChild(fileRef);
			else
				reject();
		});
	}

	/* Load Main Menu */
	document.getElementById('pauseIcon').onclick = () => {
		Promise.all([loadJsCssFile('utils.js', 'js')])
			.then(() => {

				// @ts-ignore
				const isDarkMode = window.isDarkMode();

				const mainMenuDiv = document.createElement('div');
				const mainMenuOverlay = document.createElement('div');
				mainMenuOverlay.style.cssText = `position: fixed;
				top: 0%;
				left: 0%;
				width: 100%;
				height: 100%;
				background-color: #555;
				z-index: 1000;
				opacity: .40;`;
				const mainMenuDivInner = document.createElement('div');
				if(isDarkMode) {
					mainMenuDivInner.classList.add('blackThemeInner');
				}
				mainMenuDivInner.style.cssText = `border-radius: 10px;
				overflow: hidden;
				background-color: #fff`;

				const mainMenuIframe = document.createElement('iframe');
				mainMenuIframe.src = "./popup.html?showSessions=no";
				mainMenuIframe.style.cssText = `border: 0px;
				width: 380px;
				height: 423px;`;
				mainMenuDivInner.appendChild(mainMenuIframe);

				if(isDarkMode) {
					mainMenuDiv.classList.add('blackTheme');
				}
				mainMenuDiv.classList.add('mainMenuDiv');
				mainMenuDiv.style.cssText = `position: absolute;
				z-index: 1001;
				top: 47px;
				left: 25px;
				height: 100%;
				width: 380px;
				/*border-radius: 10px;
				overflow: hidden;*/`;
				mainMenuDiv.appendChild(mainMenuDivInner);
				document.body.classList.add('blur');
				document.body.parentElement.appendChild(mainMenuDiv);
				document.body.parentElement.appendChild(mainMenuOverlay);

				mainMenuOverlay.onclick = () => {
					mainMenuDiv.parentElement.removeChild(mainMenuDiv);
					mainMenuOverlay.parentElement.removeChild(mainMenuOverlay);
					document.body.classList.remove('blur');
				}
		}).catch(console.error);
	};


	document.getElementById('settingsBtn').onclick = () => {

		if(document.getElementById('options').style.display === 'none') {
			document.getElementById('options').style.display = 'block';

			Promise.all([
				loadJsCssFile('lib/coloris/coloris.min.js', 'js'),
				loadJsCssFile('lib/coloris/coloris.min.css', 'css'),
				loadJsCssFile('part-options.css', 'css'),
			]).then(() => {
				//chrome.runtime.getBackgroundPage((bgpage) => {

					/* Blue Circle options */
					//const restoreButtonView = bgpage.getRestoreButtonView();
					const showRestoreButtonChecked = (globalParkData.restoreButtonView === 'roundIcon');
					// @ts-expect-error
					document.getElementById('showCircleInput').checked = showRestoreButtonChecked;
					document.getElementById('showCircleInput').onchange = () => {
						// @ts-expect-error
						const restoreButtonView = (document.getElementById('showCircleInput').checked ? 'roundIcon' : 'noIcon');
						chrome.runtime.sendMessage({ method: '[AutomaticTabCleaner:updateTimeout]', restoreButtonView: restoreButtonView }).catch(console.error);
					}


					/* Color Option */ // @ts-expect-error
					document.getElementById('colorisInput').value
						= '#' + globalParkData.parkBgColor;
					// @ts-expect-error
					Coloris({
						el: '.coloris'
					});
					document.getElementById('colorisInput').oninput = () => {
						// @ts-expect-error
						const parkBgColor = document.getElementById('colorisInput').value.split('#');
						if(parkBgColor.length >= 1)
							chrome.runtime.sendMessage({ method: '[AutomaticTabCleaner:updateTimeout]', parkBgColor: parkBgColor[1] }).catch(console.error);
					}

					/* All Settings */
					document.getElementById('allSettings').onclick = () => {
						chrome.runtime.sendMessage({ method: '[AutomaticTabCleaner:OpenSettingsPage]' }).catch(console.error);
					};

				//});
			}).catch(console.error);

		} else {
			document.getElementById('options').style.display = 'none';
		}
	}
}

/************************/
/*     Util Methods     */
/************************/

// @ts-expect-error
window.drawAddPageToWhiteListDialog = () => {
	if (document.getElementById('ATCSDialogiFrame'))
		return;

	showNativeUrl({ permanent: true });

	document.getElementById('screen').style.filter = 'blur(1px)';

	const iframe = document.createElement('iframe');
	iframe.id = 'ATCSDialogiFrame';
	iframe.src = chrome.runtime.getURL('dialog.html?dialog=page&url=' + searchParams.get('url'));
	iframe.style.position = 'fixed';
	iframe.style.top = '0px';
	iframe.style.left = '0px';
	iframe.style.width = '100%';
	iframe.style.height = '100%';
	iframe.style.zIndex = String(10000000);
	iframe.frameBorder = 'none';
	document.getElementsByTagName('body')[0].appendChild(iframe);
};
})();

/**
 * Restore-message matching for park.html: Chrome changes tab ID on discard/restore,
 * so the message matches if either the current tab ID or the origin (old) ID fits.
 * Top-level (outside the bootstrap IIFE): in the browser it is a plain global
 * function the IIFE calls; in jest the module.exports below lets unit tests
 * require() the REAL implementation instead of keeping a duplicated copy.
 */
function isRestoreMessageMatch(myTabIdStr: string | null, messageTabId: number | undefined, originRefId: number | undefined): boolean {
	const myTabId = parseInt(myTabIdStr as string);

	return (!isNaN(myTabId) && !!messageTabId && myTabId === messageTabId) ||
	       (!isNaN(myTabId) && !!originRefId && myTabId === originRefId);
}

// CommonJS export so unit tests call the REAL matching implementation
// (see UnsuspendCurrentTabInGroup.test.ts). No effect in the browser build.
if (typeof module != 'undefined')
	module.exports = { isRestoreMessageMatch };
