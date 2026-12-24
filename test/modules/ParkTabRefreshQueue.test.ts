/**
 * ParkTabRefreshQueue — suspended tabs without an icon are refreshed a few at a
 * time and discarded again, so a restart with hundreds of tabs never keeps all
 * park pages loaded in the single extension process.
 */
import '../lib/Chrome';

const PARK_URL = 'chrome-extension://test/park.html';

interface FakeTab { id: number; url: string; status: string; favIconUrl: string; discarded: boolean; active: boolean }

describe('ParkTabRefreshQueue', () => {
  let queue: any;
  let tabs: Map<number, FakeTab>;
  let reloaded: number[];
  let peakLoaded: number;
  let iconAfterReload: string;
  let startDiscarted: boolean;

  const tab = (id: number, o: Partial<FakeTab> = {}): FakeTab =>
    ({ id, url: `${PARK_URL}?tabId=${id}`, status: 'unloaded', favIconUrl: '', discarded: true, active: false, ...o });
  const fill = (n: number) => { for (let i = 1; i <= n; i++) tabs.set(i, tab(i)); };
  const loaded = () => [...tabs.values()].filter(t => !t.discarded).length;

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    tabs = new Map(); reloaded = []; peakLoaded = 0; iconAfterReload = 'data:image/png;base64,x'; startDiscarted = true;

    const g = global as any;
    g.TabManager = { isTabParked: (t: FakeTab) => t.url.startsWith(PARK_URL + '?') };
    g.settings = { get: jest.fn(async () => startDiscarted) };
    g.discardTab = jest.fn(async (id: number) => { tabs.get(id)!.discarded = true; });
    g.chrome.tabs.get = jest.fn(async (id: number) => {
      if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
      return { ...tabs.get(id)! };
    });
    g.chrome.tabs.reload = jest.fn(async (id: number) => {
      reloaded.push(id);
      Object.assign(tabs.get(id)!, { discarded: false, status: 'complete', favIconUrl: iconAfterReload });
      peakLoaded = Math.max(peakLoaded, loaded());
    });

    require('../../modules/ParkTabRefreshQueue');
    queue = g.ParkTabRefreshQueue;
  });

  afterEach(() => jest.useRealTimers());

  it('refreshes 900 tabs without ever loading more than MAX_PARALLEL', async () => {
    fill(900);
    for (const id of tabs.keys()) queue.add(id);

    await jest.advanceTimersByTimeAsync(120000);

    expect(new Set(reloaded).size).toBe(900);
    expect(reloaded.length).toBe(900);
    expect(peakLoaded).toBeLessThanOrEqual(queue.MAX_PARALLEL);
    expect(loaded()).toBe(0);
  });

  it('refuses a tab which is already queued and accepts it again when done', async () => {
    fill(1);
    expect(queue.add(1)).toBe(true);
    expect(queue.add(1)).toBe(false);

    await jest.advanceTimersByTimeAsync(1000);

    expect(queue.add(1)).toBe(true);
  });

  it('goes on when tabs are closed while waiting', async () => {
    fill(40);
    for (const id of [...tabs.keys()]) queue.add(id);
    for (let i = 1; i <= 39; i++) tabs.delete(i);

    await jest.advanceTimersByTimeAsync(5000);

    expect(reloaded).toContain(40);
  });

  it('does not get stuck on a tab that never gets an icon', async () => {
    iconAfterReload = '';
    fill(queue.MAX_PARALLEL + 1);
    for (const id of tabs.keys()) queue.add(id);

    await jest.advanceTimersByTimeAsync(3 * queue.LOAD_TIMEOUT_MS);

    expect(reloaded.length).toBe(queue.MAX_PARALLEL + 1);
    expect(loaded()).toBe(0);
  });

  it('skips tabs that were unsuspended or got an icon while waiting', async () => {
    tabs.set(1, tab(1, { url: 'https://example.com/' }));
    tabs.set(2, tab(2, { favIconUrl: 'data:image/png;base64,x' }));
    queue.add(1); queue.add(2);

    await jest.advanceTimersByTimeAsync(1000);

    expect(reloaded).toEqual([]);
  });

  it('does not discard a tab the user has opened meanwhile', async () => {
    fill(1);
    queue.add(1);
    await jest.advanceTimersByTimeAsync(100);
    tabs.get(1)!.active = true;
    await jest.advanceTimersByTimeAsync(1000);

    expect((global as any).discardTab).not.toHaveBeenCalled();
  });

  it('keeps a loaded tab loaded when startDiscarted is off', async () => {
    startDiscarted = false;
    tabs.set(1, tab(1, { discarded: false, status: 'complete' }));
    queue.add(1);
    await jest.advanceTimersByTimeAsync(1000);

    expect(reloaded).toEqual([1]);
    expect((global as any).discardTab).not.toHaveBeenCalled();
  });
});
