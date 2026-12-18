import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sessionScript = fileURLToPath(new URL('./chrome-session.ps1', import.meta.url));

export function getChromeEndpoint() {
  return execFileSync('mise.exe', [
    'exec', '--', 'pwsh', '-NoProfile', '-File', sessionScript,
  ], { encoding: 'utf8', windowsHide: true }).trim();
}

export async function loadPlaywright() {
  const installation = execFileSync('mise.exe', ['where', 'npm:@playwright/cli'], { encoding: 'utf8', windowsHide: true }).trim();
  const cliManifest = realpathSync(findPackageJSON('@playwright/cli', pathToFileURL(join(installation, 'package.json'))));
  const playwrightManifest = realpathSync(findPackageJSON('playwright', pathToFileURL(cliManifest)));
  const coreManifest = realpathSync(findPackageJSON('playwright-core', pathToFileURL(playwrightManifest)));
  return import(pathToFileURL(join(dirname(coreManifest), 'index.mjs')));
}

export async function connectChrome({ chromium, timeout } = {}) {
  const api = chromium ?? (await loadPlaywright()).chromium;
  return api.connect(getChromeEndpoint(), timeout === undefined ? undefined : { timeout });
}

export async function openMinimizedWindow(browser, {
  url = 'about:blank',
  isolated = false,
  width,
  height,
  focusEmulation = true,
} = {}) {
  const cdp = await browser.newBrowserCDPSession();
  let context;
  let browserContextId;
  let targetId;
  try {
    if (isolated) {
      const before = await cdp.send('Target.getBrowserContexts');
      context = await browser.newContext({ viewport: null });
      const after = await cdp.send('Target.getBrowserContexts');
      const added = after.browserContextIds.filter(id => !before.browserContextIds.includes(id));
      if (added.length !== 1) throw new Error('Could not identify the new Chrome browser context.');
      browserContextId = added[0];
    } else {
      [context] = browser.contexts();
      if (!context) throw new Error('Shared Chrome session has no default browser context.');
    }

    const marker = `about:blank#${randomUUID()}`;
    const match = page => page.url() === marker;
    const waitPage = context.waitForEvent('page', { predicate: match });
    waitPage.catch(() => {});
    ({ targetId } = await cdp.send('Target.createTarget', {
      url: marker,
      ...(browserContextId ? { browserContextId } : {}),
      newWindow: true,
      windowState: 'minimized',
      background: true,
      focus: false,
    }));
    const page = context.pages().find(match) ?? await waitPage;

    const assertMinimized = async () => {
      const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget', { targetId });
      if (bounds.windowState !== 'minimized') {
        throw new Error(`Expected minimized Chrome window, got ${bounds.windowState}.`);
      }
      return windowId;
    };
    const windowId = await assertMinimized();

    let pageCdp;
    if (focusEmulation || width !== undefined || height !== undefined) {
      pageCdp = await context.newCDPSession(page);
      if (focusEmulation) {
        await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      }
      if (width !== undefined || height !== undefined) {
        if (width === undefined || height === undefined) {
          throw new Error('Specify both width and height.');
        }
        // Avoid page.setViewportSize, which resizes the OS window and can restore minimized Chrome.
        await pageCdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 0,
          mobile: false,
        });
        await assertMinimized();
      }
    }

    if (url && url !== 'about:blank') {
      await page.goto(url);
      await assertMinimized();
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        if (isolated) await context.close();
        else if (!page.isClosed()) await page.close();
      } finally {
        await cdp.detach().catch(() => {});
      }
    };

    return { page, targetId, windowId, cdp: pageCdp, assertMinimized, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    if (isolated && context) await context.close().catch(() => {});
    else if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    await cdp.detach().catch(() => {});
    throw error;
  }
}

export async function closeWindow(browser, targetId) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    await cdp.send('Target.closeTarget', { targetId });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function main(args) {
  const [command, value] = args;
  if (command === 'open') {
    const browser = await connectChrome();
    try {
      const win = await openMinimizedWindow(browser, { url: value ?? 'about:blank', focusEmulation: false });
      console.log(JSON.stringify({ targetId: win.targetId, windowId: win.windowId, url: win.page.url() }));
    } finally {
      await browser.close();
    }
    return;
  }
  if (command === 'close' && value) {
    const browser = await connectChrome();
    try {
      await closeWindow(browser, value);
    } finally {
      await browser.close();
    }
    return;
  }
  throw new Error('Usage: chrome-window.mjs open [url] | close <targetId>');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
