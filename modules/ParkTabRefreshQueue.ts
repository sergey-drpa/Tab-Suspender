/**
 * Reloads suspended tabs that lost their icon, a few at a time.
 *
 * All park.html pages share ONE extension process with the service worker. After a
 * browser restart (or an extension crash) every suspended tab can need a reload;
 * reloading hundreds of them together keeps them all in memory at once, crashes that
 * process, and the next start repeats the same work. The queue keeps at most
 * MAX_PARALLEL pages loaded: each tab is reloaded, waited for, and discarded again
 * before the next one starts.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
class ParkTabRefreshQueue {

	static readonly MAX_PARALLEL = 10;
	static readonly LOAD_TIMEOUT_MS = 8000;
	static readonly POLL_INTERVAL_MS = 250;

	private static readonly pending: number[] = [];
	private static readonly known = new Set<number>(); // waiting or in progress
	private static running = 0;

	/** @returns false when the tab is already waiting or being refreshed */
	static add(tabId: number): boolean {
		if (ParkTabRefreshQueue.known.has(tabId))
			return false;

		ParkTabRefreshQueue.known.add(tabId);
		ParkTabRefreshQueue.pending.push(tabId);
		ParkTabRefreshQueue.pump();
		return true;
	}

	private static pump(): void {
		while (ParkTabRefreshQueue.running < ParkTabRefreshQueue.MAX_PARALLEL && ParkTabRefreshQueue.pending.length > 0) {
			const tabId = ParkTabRefreshQueue.pending.shift();
			ParkTabRefreshQueue.running++;
			ParkTabRefreshQueue.refresh(tabId)
				.catch((e) => console.warn(`[ParkTabRefreshQueue] tab ${tabId} skipped:`, e))
				.finally(() => {
					ParkTabRefreshQueue.running--;
					ParkTabRefreshQueue.known.delete(tabId);
					ParkTabRefreshQueue.pump();
				});
		}
	}

	private static async refresh(tabId: number): Promise<void> {
		// The tab may have waited for a while: re-check it before touching it.
		const before = await chrome.tabs.get(tabId);
		if (!TabManager.isTabParked(before) || ParkTabRefreshQueue.hasIcon(before))
			return;

		const discardAfter = before.discarded || await settings.get('startDiscarted');

		await chrome.tabs.reload(tabId);

		const deadline = Date.now() + ParkTabRefreshQueue.LOAD_TIMEOUT_MS;
		let tab: chrome.tabs.Tab;
		do {
			await new Promise<void>((r) => setTimeout(r, ParkTabRefreshQueue.POLL_INTERVAL_MS));
			tab = await chrome.tabs.get(tabId);
		} while (!(tab.status === 'complete' && ParkTabRefreshQueue.hasIcon(tab)) && Date.now() < deadline);

		// The user may have opened or unsuspended the tab meanwhile - leave it alone then.
		if (discardAfter && !tab.active && !tab.discarded && TabManager.isTabParked(tab))
			await discardTab(tabId);
	}

	private static hasIcon(tab: chrome.tabs.Tab): boolean {
		return tab.favIconUrl != null && tab.favIconUrl !== '';
	}
}

// @ts-ignore
if (typeof global !== "undefined") global.ParkTabRefreshQueue = ParkTabRefreshQueue;
