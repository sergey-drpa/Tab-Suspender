/**
 * park.ts — with startDiscarted on, a suspended tab restored in the background
 * discards itself at browser startup. Runs the real park.ts.
 */
import '../lib/Chrome';

const START_AT = 1700000100000;
const PREVIOUS_SESSION = START_AT - 60000;
const DISCARD = '[AutomaticTabCleaner:DiscardTab]';

describe('park.ts — self discard on startup', () => {
  let sent: string[];

  async function openParkPage({ active = false, sessionId = PREVIOUS_SESSION, parkData = {}, age = 1000 } = {}) {
    jest.resetModules();
    jest.useFakeTimers({ now: START_AT + age });
    sent = [];

    window.history.replaceState(null, '', `/park.html?tabId=42&title=T&url=https%3A%2F%2Fexample.com&sessionId=${sessionId}`);
    document.body.innerHTML = ['resoteImg', 'topRestore', 'screenDiv', 'title', 'titleImg', 'title_div', 'nativeUrl', 'nativeUrlSpan', 'nativeUrlButton', 'favicon']
      .map(id => `<div id="${id}"></div>`).join('') + '<img id="screen">';

    const chrome = (global as any).chrome;
    chrome.runtime.onMessage = { addListener: jest.fn() };
    chrome.runtime.sendMessage = jest.fn(async (m: { method: string }) => {
      sent.push(m.method);
      if (m.method === '[TS:getScreen]') return { scr: null, pixRat: null };
      if (m.method === '[TS:dataForParkPage]')
        return { startDiscarded: true, startAt: START_AT, isFirstTimeTabDiscard: true, isTabMarkedForUnsuspend: false, parkBgColor: 'FFFFFF', ...parkData };
    });
    // The active tab of the window is always some tab with active=true
    chrome.tabs.query = jest.fn((_q: unknown, cb: (t: unknown[]) => void) => cb([{ id: active ? 42 : 1, active: true }]));
    chrome.tabs.getCurrent = jest.fn((cb?: (t: unknown) => void) => {
      const tab = { id: 42, active };
      if (cb) cb(tab);
      return Promise.resolve(tab);
    });

    require('../../park');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await jest.advanceTimersByTimeAsync(1400);
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('discards a background tab', async () => {
    await openParkPage();
    expect(sent).toContain(DISCARD);
  });

  it('still does so when restoring many tabs takes a minute', async () => {
    await openParkPage({ age: 60000 });
    expect(sent).toContain(DISCARD);
  });

  it('keeps the active tab', async () => {
    await openParkPage({ active: true });
    expect(sent).not.toContain(DISCARD);
  });

  it('keeps a tab suspended in the current session', async () => {
    await openParkPage({ sessionId: START_AT });
    expect(sent).not.toContain(DISCARD);
  });

  it('keeps a tab which is being unsuspended', async () => {
    await openParkPage({ parkData: { isTabMarkedForUnsuspend: true } });
    expect(sent).not.toContain(DISCARD);
  });

  it('does nothing when startDiscarted is off', async () => {
    await openParkPage({ parkData: { startDiscarded: false } });
    expect(sent).not.toContain(DISCARD);
  });
});
