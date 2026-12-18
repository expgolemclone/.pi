import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { connectChrome, getChromeEndpoint, openMinimizedWindow } from '../tools/chrome-window.mjs';

const windowTool = fileURLToPath(new URL('../tools/chrome-window.mjs', import.meta.url));

test('chrome-session returns the shared Playwright pipe idempotently', () => {
  const first = getChromeEndpoint();
  const second = getChromeEndpoint();
  assert.match(first, /^\\\\\.\\pipe\\/);
  assert.equal(second, first);
});

test('chrome-window opens and closes minimized work windows without altering viewport state', async () => {
  const browser = await connectChrome();
  try {
    const work = await openMinimizedWindow(browser, {
      url: 'data:text/html,<title>pi-minimized-default</title>',
      width: 960,
      height: 640,
    });
    try {
      assert.equal(await work.page.title(), 'pi-minimized-default');
      assert.deepEqual(await work.page.evaluate(() => ({ width: innerWidth, height: innerHeight })), { width: 960, height: 640 });
      await work.assertMinimized();
    } finally {
      await work.close();
    }

    const isolated = await openMinimizedWindow(browser, {
      isolated: true,
      url: 'data:text/html,<title>pi-minimized-isolated</title>',
    });
    try {
      assert.equal(await isolated.page.title(), 'pi-minimized-isolated');
      await isolated.assertMinimized();
    } finally {
      await isolated.close();
    }
  } finally {
    await browser.close();
  }
});

test('chrome-window CLI opens a minimized window and closes only that target', () => {
  const opened = JSON.parse(execFileSync(process.execPath, [
    windowTool, 'open', 'data:text/html,<title>pi-minimized-cli</title>',
  ], { encoding: 'utf8', windowsHide: true }));
  assert.ok(opened.targetId);
  assert.equal(typeof opened.windowId, 'number');
  try {
    assert.equal(opened.url, 'data:text/html,<title>pi-minimized-cli</title>');
  } finally {
    execFileSync(process.execPath, [windowTool, 'close', opened.targetId], { encoding: 'utf8', windowsHide: true });
  }
  assert.match(getChromeEndpoint(), /^\\\\\.\\pipe\\/);
});
