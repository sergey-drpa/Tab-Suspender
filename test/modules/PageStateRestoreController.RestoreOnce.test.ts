/**
 * PageStateRestoreController — form data is restored once per expectRestore() (#15)
 *
 * Restoring fires 'change' events. old.reddit answers a change on its flair checkbox by
 * reloading the page; each reload asked for the form data again inside the 7s TIMEOUT window
 * and got it, because the tabMap entry was kept and the IndexedDB record was deleted by the
 * wrong key (actual tab ID instead of the tab ID the data was stored under).
 */

import '../lib/Chrome';
import '../typing/global.d';

(global as any).sessionsPageUrl  = 'chrome-extension://test/sessions.html';
(global as any).wizardPageUrl    = 'chrome-extension://test/wizard_background.html';
(global as any).historyPageUrl   = 'chrome-extension://test/history.html';
(global as any).parkUrl          = 'chrome-extension://test/park.html';
(global as any).trace            = false;
(global as any).debug            = false;
(global as any).debugScreenCache = false;
(global as any).TSSessionId      = 123456;
(global as any).FD_DB_NAME       = 'fd';

describe('PageStateRestoreController — restore once', () => {
  let PageStateRestoreControllerClass: any;
  let store: Map<number, any>;
  let deletedKeys: unknown[];

  beforeAll(() => {
    jest.resetModules();
    require('../../modules/PageStateRestoreController');
    PageStateRestoreControllerClass = (global as any).PageStateRestoreController;
  });

  beforeEach(() => {
    store = new Map();
    deletedKeys = [];
    (global as any).database = {
      queryIndex: (query: any, callback: (fields: any) => void) => {
        callback(store.get(query.params[0]) ?? null);
      },
      executeDelete: (query: any) => {
        const key = query.IDB.params[0];
        deletedKeys.push(key);
        store.delete(key);
      },
    };
  });

  it('a second request within the TIMEOUT window gets nothing (tab ID changed since park)', async () => {
    const controller = new PageStateRestoreControllerClass();
    const storedTabId = 610460319;
    const actualTabId = 42;
    store.set(storedTabId, { tabId: storedTabId, data: { inputs: { flair_enabled: { 1: 'checked' } } } });

    controller.expectRestore(actualTabId, String(storedTabId), 'https://old.reddit.com/r/x/comments/1/');

    const first = await controller.getFormRestoreDataAndRemove(actualTabId);
    expect(first).not.toBeNull();
    expect(first.formData.inputs.flair_enabled[1]).toBe('checked');

    // The page reloads (in response to the restored 'change') and asks again.
    const second = await controller.getFormRestoreDataAndRemove(actualTabId);
    expect(second).toBeNull();

    expect(deletedKeys).toEqual([storedTabId]);
    expect(store.has(storedTabId)).toBe(false);
  });

  it('a second request gets nothing when the tab ID did not change', async () => {
    const controller = new PageStateRestoreControllerClass();
    store.set(7, { tabId: 7, data: { texts: { text: { 1: 'draft' } } } });

    controller.expectRestore(7, '7', 'https://example.com/');

    expect(await controller.getFormRestoreDataAndRemove(7)).not.toBeNull();
    expect(await controller.getFormRestoreDataAndRemove(7)).toBeNull();
    expect(store.has(7)).toBe(false);
  });
});
