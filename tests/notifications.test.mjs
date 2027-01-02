import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, cpSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { findPackageJSON, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test, { after } from 'node:test';
import { aiRoot, packageRoot, sdk } from './support/pi-runtime.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const piEntry = pathToFileURL(join(packageRoot, 'dist/index.js'));
const tuiManifest = findPackageJSON('@earendil-works/pi-tui', piEntry);
const { Editor, StdinBuffer, TuiAltScreen, TuiMainScreen } = await import(pathToFileURL(join(dirname(tuiManifest), 'dist/index.js')));
const { getEditorTheme, theme, setTerminalColors } = await import(pathToFileURL(join(packageRoot, 'dist/modes/interactive/theme/theme.js')));
const imports = registerHooks({
  resolve(specifier, ctx, next) {
    return next(specifier, specifier.startsWith('@earendil-works/') ? { ...ctx, parentURL: piEntry.href } : ctx);
  },
});
const { default: notifier, soundCommand } = await import('../agent/extensions/notify.ts');
imports.deregister();
const soundPath = join(root, 'agent/sounds/ready.wav');
mkdirSync(join(process.env.DEV_ROOT, 'tmp'), { recursive: true });
const home = mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-notifications-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
const piRoot = join(home, '.pi');
for (const path of ['agent/AGENTS.md', 'agent/mcp.json', 'agent/settings.json',
  'agent/sounds', 'agent/extensions/custom-compaction', 'agent/extensions/fast-mode', 'agent/extensions/notify.ts']) {
  mkdirSync(dirname(join(piRoot, path)), { recursive: true });
  cpSync(join(root, path), join(piRoot, path), { recursive: true });
}
const integrationPath = join(home, 'AppData/Local/kintone-workspace/integrations/pi.ts');
mkdirSync(dirname(integrationPath), { recursive: true });
writeFileSync(integrationPath, "export default function (pi) { pi.registerMcpServer('kintone', { command: process.execPath }); }\n");

const success = { code: 0, killed: false, stdout: '', stderr: '' };
const decode = args => Buffer.from(args[6], 'base64').toString('utf16le');
const originalColors = { foreground: { r: 170, g: 187, b: 204 }, background: { r: 17, g: 34, b: 51 } };
const readyWrite = '\x1b]10;#000000\x07\x1b]11;#ffffff\x07';
const restoredWrite = '\x1b]10;#aabbcc\x07\x1b]11;#112233\x07';

function terminalEnvironment(t, value = 'fixture-terminal') {
  t.mock.property(process, 'platform', 'win32');
  const old = process.env.WT_SESSION;
  if (value === null) delete process.env.WT_SESSION;
  else process.env.WT_SESSION = value;
  t.after(() => { if (old === undefined) delete process.env.WT_SESSION; else process.env.WT_SESSION = old; });
}

function harness(t, exec = t.mock.fn(async () => success), extension = notifier) {
  const handlers = new Map();
  const writes = [];
  const minimizes = [];
  const restores = [];
  const windowWrites = [];
  const widgets = [];
  const appearances = [];
  const notifications = [];
  let listener;
  let resolveColors;
  let rejectColors;
  let onLateReply;
  let removed = false;
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (value, ...args) => {
    if (String(value) === '\x1b[2t') { minimizes.push(String(value)); windowWrites.push(String(value)); return true; }
    if (String(value) === '\x1b[1t') { restores.push(String(value)); windowWrites.push(String(value)); return true; }
    if (/^\x1b\]1[01];/.test(String(value))) { writes.push(String(value)); return true; }
    return write(value, ...args);
  });
  setTerminalColors(originalColors);
  sdk.initTheme('system');
  const ctx = { mode: 'tui', ui: {
    theme,
    onTerminalInput: handler => { listener = handler; return () => { listener = undefined; removed = true; }; },
    notify: (message, level) => notifications.push([message, level]),
    setWidget: (key, value) => {
      if (typeof value === 'function') {
        const component = value({
          mode: 'regular', invalidate() {}, requestRender() { appearances.push(theme.appearance); },
          queryTerminalColors: options => new Promise((resolve, reject) => {
            resolveColors = resolve;
            rejectColors = reject;
            onLateReply = options.onLateReply;
          }),
        });
        value = component.render(80);
      }
      widgets.push([key, value]);
    },
  } };
  extension({ on: (name, handler) => handlers.set(name, handler), exec });
  return { handlers, ctx, exec, writes, minimizes, restores, windowWrites, widgets, appearances, notifications,
    replyColors: colors => resolveColors(colors), rejectColors: error => rejectColors(error), lateReply: () => onLateReply,
    input: value => listener?.(value), removed: () => removed };
}

function settle(h) { return h.handlers.get('agent_settled')({}, h.ctx); }
function shutdown(h) { h.handlers.get('session_shutdown')({}, h.ctx); }

test('bundled sound is the unchanged installed chime and retains its license', () => {
  const wav = readFileSync(soundPath);
  assert.equal(createHash('sha256').update(wav).digest('hex'), 'e5efb3b64c4abfc6b315530b737e89cebe6e11cb2a5b6e4b6958e2a007072039');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.match(readFileSync(join(root, 'agent/sounds/LICENSE.zzfx'), 'utf8'), /Copyright \(c\) 2019 Frank Force/);
});

test('Pi discovers each extension once and loads the integration', async () => {
  const result = await sdk.discoverAndLoadExtensions([integrationPath], piRoot, join(piRoot, 'agent'));
  assert.deepEqual(result.errors, []);
  const paths = result.extensions.map(extension => extension.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(result.extensions.filter(({ path }) => path === integrationPath).length, 1);
  assert.equal(result.runtime.mcpServers.list().length, 1);
  for (const path of ['notify.ts', 'custom-compaction/index.ts', 'fast-mode/index.ts']) {
    assert.ok(paths.includes(join(piRoot, 'agent/extensions', path)));
  }
});

test('settlement is interactive-only and does not start work while loading', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  assert.equal(h.exec.mock.callCount(), 0);
  for (const mode of ['print', 'json', 'rpc']) {
    const ctx = { ...h.ctx, mode };
    await h.handlers.get('agent_settled')({}, ctx);
  }
  assert.equal(h.exec.mock.callCount(), 0);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.windowWrites, []);
  assert.deepEqual(h.widgets, []);
});

test('only started interactive runs and their steering and follow-ups minimize the terminal', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  const input = h.handlers.get('input');
  await input({ source: 'interactive', text: 'rejected' }, h.ctx);
  assert.deepEqual(h.minimizes, []);
  h.handlers.get('before_agent_start')({ messageType: 'custom' }, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx);
  assert.deepEqual(h.minimizes, []);
  await input({ source: 'interactive', text: 'accepted' }, h.ctx);
  h.handlers.get('before_agent_start')({ messageType: 'user' }, h.ctx);
  assert.deepEqual(h.minimizes, []);
  h.ctx.signal = new AbortController().signal;
  h.handlers.get('agent_start')({}, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx); // Internal retry, no new submission.
  assert.equal(h.minimizes.length, 1);
  for (const streamingBehavior of ['steer', 'followUp']) {
    const event = { source: 'interactive', text: 'fixture prompt', streamingBehavior };
    assert.equal(await h.handlers.get('input')(event, h.ctx), undefined);
    assert.equal(event.text, 'fixture prompt');
  }
  assert.deepEqual(h.minimizes, ['\x1b[2t', '\x1b[2t', '\x1b[2t']);
  assert.equal(h.exec.mock.callCount(), 0);
  shutdown(h);
});

test('blocking UI prompts restore only a window minimized by this run', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  const prompt = () => h.handlers.get('ui_prompt_start')({ kind: 'confirm' }, h.ctx);
  const answered = () => h.handlers.get('ui_prompt_end')({ kind: 'confirm' }, h.ctx);
  prompt();
  assert.deepEqual(h.windowWrites, []);
  answered();
  await h.handlers.get('input')({ source: 'interactive', text: 'run' }, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx);
  prompt();
  h.ctx.signal = new AbortController().signal;
  const steer = () => h.handlers.get('input')({ source: 'interactive', streamingBehavior: 'steer' }, h.ctx);
  await steer();
  assert.deepEqual(h.windowWrites, ['\x1b[2t', '\x1b[1t']);
  answered();
  await steer();
  prompt();
  assert.deepEqual(h.windowWrites, ['\x1b[2t', '\x1b[1t', '\x1b[2t', '\x1b[1t']);
  shutdown(h);
});

test('noninteractive and extension inputs do not minimize a window', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  for (const mode of ['print', 'json', 'rpc']) {
    const ctx = { ...h.ctx, mode };
    await h.handlers.get('input')({ source: 'interactive', text: 'prompt' }, ctx);
    h.handlers.get('agent_start')({}, ctx);
  }
  for (const source of ['extension', 'rpc']) {
    await h.handlers.get('input')({ source, text: 'prompt' }, h.ctx);
    h.handlers.get('agent_start')({}, h.ctx);
  }
  assert.deepEqual(h.minimizes, []);
  assert.equal(h.exec.mock.callCount(), 0);
});

test('Sway serializes a fast completion with hiding, keeping the original terminal and workspace', async t => {
  t.mock.property(process, 'platform', 'linux');
  t.mock.property(process, 'env', { ...process.env, WEZTERM_PANE: '0', WEZTERM_UNIX_SOCKET: '/run/wezterm/gui-sock-81', SWAYSOCK: 'test' });
  const hidden = Promise.withResolvers();
  const moves = [];
  let title = 'pi';
  let inScratchpad = false;
  const h = harness(t, t.mock.fn(async (command, args) => {
    if (command === 'pw-play') return success;
    if (command === 'wezterm') return { ...success, stdout: JSON.stringify([{ pane_id: 0, title: 'pi' }]) };
    if (args.includes('get_tree')) {
      const node = values => ({ nodes: [], floating_nodes: [], ...values });
      const pi = node({ id: 8, name: inScratchpad ? 'updated' : title, pid: 81, visible: !inScratchpad, type: 'con' });
      return { ...success, stdout: JSON.stringify(node({ nodes: [
        node({ type: 'workspace', name: '2', num: 2, nodes: [
          node({ id: 9, name: 'pi', pid: 81, focused: true }), ...(inScratchpad ? [] : [pi]),
        ] }),
        node({ type: 'workspace', name: '__i3_scratch', floating_nodes: inScratchpad ? [pi] : [] }),
      ] })) };
    }
    moves.push(args[0]);
    if (moves.length === 1) {
      await hidden.promise;
      inScratchpad = true;
    }
    return success;
  }));
  h.ctx.ui.setTitle = value => { title = value; };
  await h.handlers.get('input')({ source: 'interactive' }, h.ctx);
  const running = h.handlers.get('agent_start')({}, h.ctx);
  const restored = settle(h);
  await h.replyColors(originalColors);
  hidden.resolve();
  await Promise.all([running, restored]);
  assert.equal(title, 'pi');
  assert.deepEqual(moves, ['[con_id=8 pid=81] move scratchpad', '[con_id=8 pid=81] move workspace number 2, floating disable']);
  assert.ok(h.exec.mock.calls.some(({ arguments: [cmd, args] }) => cmd === 'pw-play' && args[0] === soundPath));
  assert.deepEqual(h.windowWrites, []);
  h.input('x');
  assert.deepEqual(h.writes, [readyWrite, restoredWrite]);
  assert.deepEqual(h.notifications, []);
  shutdown(h);
});

test('without Windows Terminal a prompt does not minimize a window', async t => {
  terminalEnvironment(t, null);
  const h = harness(t);
  await h.handlers.get('input')({ source: 'interactive', text: 'prompt' }, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx);
  assert.deepEqual(h.minimizes, []);
});

test('settlement restores immediately on the same stream after minimize', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  await h.handlers.get('input')({ source: 'interactive', text: 'first' }, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx);
  settle(h);
  assert.deepEqual(h.windowWrites, ['\x1b[2t', '\x1b[1t']);
  h.input('x');
  await h.handlers.get('input')({ source: 'interactive', text: 'second' }, h.ctx);
  h.handlers.get('agent_start')({}, h.ctx);
  settle(h);
  await h.replyColors(originalColors);
  assert.deepEqual(h.windowWrites, ['\x1b[2t', '\x1b[1t', '\x1b[2t', '\x1b[1t']);
  assert.equal(h.exec.mock.callCount(), 2);
  shutdown(h);
});

test('programmatic runs restore the terminal even without an interactive submission', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  settle(h);
  await h.replyColors(originalColors);
  assert.deepEqual(h.windowWrites, ['\x1b[1t']);
  shutdown(h);
});

test('without Windows Terminal only the sound is played', async t => {
  terminalEnvironment(t, null);
  const h = harness(t);
  settle(h);
  assert.equal(h.exec.mock.callCount(), 1);
  const [command, args, options] = h.exec.mock.calls[0].arguments;
  assert.equal(command, 'mise.exe');
  assert.deepEqual(args.slice(0, 6), ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.ok(decode(args).includes(`$SoundPath = '${soundPath}'`));
  assert.equal(options.timeout, 10000);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.windowWrites, []);
  assert.deepEqual(h.widgets, []);
});

test('settlement switches to readable white and restores both colors on input', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  settle(h);
  await h.replyColors(originalColors);
  assert.equal(h.exec.mock.callCount(), 1);
  assert.ok(decode(h.exec.mock.calls[0].arguments[1]).includes('$player.PlaySync()'));
  assert.deepEqual(h.restores, ['\x1b[1t']);
  assert.ok(h.writes.includes(readyWrite));
  assert.deepEqual(h.appearances, ['light']);
  assert.ok(theme.colors.text.r < 128 && theme.colors.userMessageBg.r > 200);
  assert.deepEqual(h.widgets.at(-1), ['ready-window', undefined]);
  assert.equal(h.input('\x1b]11;rgb:1111/2222/3333\x07'), undefined);
  h.input('\x1b[I');
  h.input('\x1b[97;1:3u');
  assert.ok(!h.writes.includes(restoredWrite));
  assert.equal(h.input('x'), undefined);
  assert.deepEqual(h.writes, [readyWrite, restoredWrite]);
  assert.deepEqual(h.appearances, ['light', 'dark']);
  assert.equal(theme.name, 'system');
  shutdown(h);
  assert.equal(h.removed(), true);
});

test('shutdown and a programmatic new run restore the background exactly once', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  for (const event of ['agent_start', 'session_shutdown']) {
    settle(h);
    await h.replyColors(originalColors);
    h.handlers.get(event)({}, h.ctx);
  }
  assert.equal(h.writes.filter(value => value === restoredWrite).length, 2);
  shutdown(h);
  assert.equal(h.writes.filter(value => value === restoredWrite).length, 2);
});

test('input during settlement cancels pending visual work without consuming the key or cancelling sound', async t => {
  terminalEnvironment(t);
  let finishSound;
  const exec = t.mock.fn(() => new Promise(resolve => { finishSound = resolve; }));
  const h = harness(t, exec);
  settle(h);
  assert.equal(h.input('x'), undefined);
  assert.equal(exec.mock.calls[0].arguments[2].signal.aborted, false);
  h.replyColors(originalColors);
  finishSound(success);
  await Promise.resolve();
  assert.equal(exec.mock.callCount(), 1);
  assert.deepEqual(h.restores, ['\x1b[1t']);
  assert.ok(!h.writes.includes(readyWrite));
  shutdown(h);
});

test('fullscreen navigation acknowledges completion without consuming input or corrupting a split paste', async t => {
  terminalEnvironment(t);
  const stdin = new EventEmitter();
  t.mock.getter(process, 'stdin', () => stdin);
  const h = harness(t);
  const buffer = new StdinBuffer();
  const terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false,
    start(receive) {
      buffer.on('data', receive);
      buffer.on('paste', text => receive('\x1b[200~' + text + '\x1b[201~'));
      stdin.on('data', data => buffer.process(data));
    },
    write() {}, stop() { buffer.destroy(); }, hideCursor() {}, showCursor() {},
  };
  const tui = new TuiAltScreen(terminal);
  const editor = new Editor(tui, getEditorTheme());
  let submitted;
  editor.onSubmit = text => { submitted = text; };
  tui.addChild({ render: () => Array.from({ length: 100 }, (_, i) => String(i)), invalidate() {} });
  tui.addChild(editor);
  tui.setFocus(editor);
  tui.start();
  t.after(() => tui.stop());
  tui.renderNow();
  const send = data => stdin.emit('data', Buffer.from(data));
  h.ctx.ui.setWidget = (_key, widget) => widget?.(tui);
  h.ctx.ui.onTerminalInput = handler => tui.addInputListener(handler);
  function ready() {
    settle(h);
    send('\x1b]10;rgb:aaaa/bbbb/cccc\x07\x1b]11;rgb:1111/2222/3333\x07\x1b[?1;2c');
  }
  for (const input of ['\x1b[5~', '\x1b[<64;5;6M']) {
    ready();
    await Promise.resolve();
    send('\x1b[97;1:3u\x1b[I\x1b[<35;1;1M');
    assert.equal(h.writes.at(-1), readyWrite);
    const top = tui.viewportTop;
    send(input.slice(0, 3));
    send(input.slice(3));
    tui.renderNow();
    assert.ok(tui.viewportTop < top);
    assert.equal(h.writes.at(-1), restoredWrite);
    assert.equal(stdin.listenerCount('data'), 1);
  }
  ready();
  send('\x1b[200~before-');
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  send('after\x1b[201~\r\x1b');
  assert.equal(submitted, 'before-after');
  assert.equal(h.writes.at(-1), restoredWrite);
  ready();
  await Promise.resolve();
  t.mock.timers.tick(100); // The previous paste's trailing ESC has now timed out.
  assert.equal(h.writes.at(-1), readyWrite);
  shutdown(h);
  assert.equal(stdin.listenerCount('data'), 1);
  assert.equal(h.writes.at(-1), restoredWrite);
});

test('sound and color errors are visible without holding up the next turn', async t => {
  terminalEnvironment(t);
  const first = Promise.withResolvers();
  const exec = t.mock.fn(() => first.promise);
  const h = harness(t, exec);
  assert.equal(settle(h), undefined);
  h.rejectColors(new Error('query failure'));
  first.resolve({ ...success, code: 1, stderr: 'sound failure' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.notifications.length, 2);
  assert.ok(h.notifications.some(([text]) => text.includes('sound failure')));
  assert.ok(h.notifications.some(([text]) => text.includes('query failure')));
  for (const [, level] of h.notifications) assert.equal(level, 'error');
  assert.deepEqual(h.restores, ['\x1b[1t']);
  shutdown(h);
});

test('new turns, repeat settlement and shutdown cancel stale audio and ignore late failures', async t => {
  terminalEnvironment(t, null);
  const pending = [];
  const h = harness(t, t.mock.fn((_command, _args, { signal }) => {
    const task = Promise.withResolvers();
    pending.push({ ...task, signal });
    return task.promise;
  }));
  assert.equal(settle(h), undefined);
  h.handlers.get('agent_start')({}, h.ctx);
  assert.equal(pending[0].signal.aborted, true);
  settle(h);
  settle(h);
  assert.equal(pending[1].signal.aborted, true);
  assert.equal(pending[2].signal.aborted, false);
  shutdown(h);
  assert.equal(pending[2].signal.aborted, true);
  for (const task of pending) task.reject(new Error('stale'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.notifications, []);
});

test('a missing or partial color reply leaves the terminal unchanged without an error', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  for (const colors of [{}, { foreground: originalColors.foreground }, { background: originalColors.background }]) {
    settle(h);
    await h.replyColors(colors);
    assert.deepEqual(h.widgets.at(-1), ['ready-window', undefined]);
    assert.equal(h.input('x'), undefined);
  }
  assert.equal(h.exec.mock.callCount(), 3);
  assert.deepEqual(h.restores, ['\x1b[1t', '\x1b[1t', '\x1b[1t']);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.appearances, []);
  assert.deepEqual(h.notifications, []);
  shutdown(h);
});

test('a late complete color reply marks and restores the terminal exactly once', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  settle(h);
  await h.replyColors({ foreground: originalColors.foreground });
  assert.deepEqual(h.writes, []);
  const lateReply = h.lateReply();
  assert.equal(typeof lateReply, 'function');
  lateReply(originalColors);
  lateReply(originalColors);
  assert.deepEqual(h.writes, [readyWrite]);
  assert.equal(h.input('x'), undefined);
  assert.deepEqual(h.writes, [readyWrite, restoredWrite]);
  assert.deepEqual(h.appearances, ['light', 'dark']);
  shutdown(h);
});

test('the real Pi TUI applies a late partial color response and restores it on input', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  const terminalWrites = [];
  let receive;
  const terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false,
    start: onInput => { receive = onInput; }, stop: () => {},
    write: data => terminalWrites.push(data), hideCursor: () => {}, showCursor: () => {},
  };
  const tui = new TuiMainScreen(terminal);
  tui.start();
  t.after(() => tui.stop());
  h.ctx.ui.onTerminalInput = handler => tui.addInputListener(handler);
  h.ctx.ui.setWidget = (key, value) => {
    if (typeof value === 'function') value = value(tui).render(80);
    h.widgets.push([key, value]);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  settle(h);
  assert.ok(terminalWrites.some(data => data.includes('\x1b]10;?\x07\x1b]11;?\x07')));
  receive('\x1b]10;rgb:aaaa/bbbb/cccc\x07');
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(h.writes, []);
  receive('\x1b]11;rgb:1111/2222/3333\x07');
  receive('\x1b[?1;2c');
  await Promise.resolve();
  assert.deepEqual(h.writes, [readyWrite]);
  receive('x');
  assert.deepEqual(h.writes, [readyWrite, restoredWrite]);
  shutdown(h);
});

test('late colors from an acknowledged run cannot change the next run', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  settle(h);
  await h.replyColors({});
  const lateReply = h.lateReply();
  assert.equal(typeof lateReply, 'function');
  h.input('x');
  settle(h);
  await h.replyColors(originalColors);
  lateReply(originalColors);
  assert.deepEqual(h.writes, [readyWrite]);
  h.input('y');
  assert.deepEqual(h.writes, [readyWrite, restoredWrite]);
  shutdown(h);
});

test('an existing light appearance is restored as light', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  h.ctx.ui.theme = { name: 'light', appearance: 'light' };
  settle(h);
  await h.replyColors(originalColors);
  h.input('x');
  assert.deepEqual(h.appearances, []);
  assert.ok(h.writes.includes(restoredWrite));
  shutdown(h);
});

test('a dark fixed theme is not made unreadable, including for a late reply', async t => {
  terminalEnvironment(t);
  const h = harness(t);
  h.ctx.ui.theme = { name: 'dark', appearance: 'dark' };
  settle(h);
  await h.replyColors(originalColors);
  h.lateReply()(originalColors);
  h.input('x');
  settle(h);
  await h.replyColors({});
  h.lateReply()(originalColors);
  h.lateReply()(originalColors);
  assert.equal(h.exec.mock.callCount(), 2);
  assert.deepEqual(h.restores, ['\x1b[1t', '\x1b[1t']);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.notifications, [
    ["White completion background requires Pi's system or a light theme", 'warning'],
    ["White completion background requires Pi's system or a light theme", 'warning'],
  ]);
  shutdown(h);
});

test('PowerShell sound command uses encoded input and loads the WAV once', t => {
  t.mock.property(process, 'platform', 'win32');
  const cmd = soundCommand();
  assert.equal(cmd.command, 'mise.exe');
  assert.deepEqual(cmd.args.slice(0, 6), ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.doesNotMatch(decode(cmd.args), /Set-ExecutionPolicy|Bypass/i);
  assert.ok(!cmd.args.includes('-ExecutionPolicy'));
  assert.ok(!cmd.args.includes('-File'));
  const script = decode(cmd.args);
  assert.doesNotMatch(script, /WindowsRuntime|SystemSounds/);
  assert.ok(script.indexOf('$player.Load()') < script.indexOf('$player.PlaySync()'));
  assert.equal(script.match(/\.PlaySync\(/g).length, 1);
  assert.match(script, /finally\s*\{\s*\$player\.Dispose\(\)/);
  const path = "C:\\音\\O'Brien\\ready.wav";
  assert.ok(decode(soundCommand(path).args).includes(`$SoundPath = '${path.replaceAll("'", "''")}'`));
});

test('real audio plays under Restricted without a .ps1 or policy relaxation', { skip: process.platform !== 'win32' }, async t => {
  const directory = mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-notify-policy-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'blocked.ps1');
  writeFileSync(file, "Write-Output 'This script must not execute'\n");
  const blocked = spawnSync('mise.exe', [
    'exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted', '-File', file,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(blocked.error);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /about_Execution_Policies/);
  const { args, options, command } = soundCommand(join(piRoot, 'agent/sounds/ready.wav'));
  const { stdout } = await promisify(execFile)(command, [...args.slice(0, 3), '-ExecutionPolicy', 'Restricted', ...args.slice(3)], { ...options, encoding: 'utf8' });
  assert.equal(stdout, '');
});

test('real Pi restores the correct Windows Terminal even from an inactive tab', { timeout: 120000, skip: process.platform !== 'win32' }, async t => {
  const directory = mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-notify-terminal-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const agentDir = join(directory, '.pi/agent');
  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  cpSync(join(root, 'agent/extensions/notify.ts'), join(agentDir, 'extensions/notify.ts'));
  cpSync(join(root, 'agent/sounds'), join(agentDir, 'sounds'), { recursive: true });
  const config = JSON.parse(readFileSync(join(root, 'agent/settings.json'), 'utf8'));
  const fixturePath = join(directory, 'fixture.ts');
  const settings = JSON.stringify({ ...config, extensions: [fixturePath], packages: [], lastChangelogVersion: sdk.VERSION,
    enableInstallTelemetry: false, cacheWarming: 'off', defaultProjectTrust: 'never' });
  writeFileSync(join(agentDir, 'settings.json'), settings);
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ openai: {
    type: 'oauth', access: 'fixture-oauth-access', refresh: 'fixture-refresh', expires: 9999999999999,
  } }));
  writeFileSync(join(agentDir, 'AGENTS.md'), '# Fixture instructions\n');
  const paths = Object.fromEntries(['ready', 'go', 'done', 'query', 'color', 'theme', 'input', 'key', 'command',
    'commandDone', 'submit', 'running', 'stream', 'followUp', 'release', 'quick', 'events', 'quit'].map(name => [name, join(directory, name)]));
  const moduleUrl = path => JSON.stringify(pathToFileURL(path).href);
  const fixture = String.raw`
    import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
    import { fauxProvider, fauxAssistantMessage } from ${moduleUrl(join(aiRoot, 'dist/providers/faux.js'))};
    import { createProvider } from ${moduleUrl(join(aiRoot, 'dist/models.js'))};
    const paths = ${JSON.stringify(paths)};
    export default function(pi) {
      const thinkingLevelMap = { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
      const faux = fauxProvider({ provider: 'openai', models: [{ id: ${JSON.stringify(config.defaultModel)}, reasoning: true }] });
      const models = faux.provider.getModels().map(model => ({ ...model, thinkingLevelMap }));
      pi.registerProvider(createProvider({ id: 'openai', models, api: faux.provider, auth: { oauth: { name: 'Fixture',
        login: async () => { throw new Error('No login in tests'); },
        refresh: async () => { throw new Error('No refresh in tests'); },
        toAuth: async () => ({ apiKey: 'fixture-oauth-access' }),
      } } }));
      faux.setResponses(['first', 'second', 'interactive', 'steering', 'follow-up', 'quick'].map(text => fauxAssistantMessage(text + ' fixture answer')));
      let timer;
      let tui;
      let lastInput = '';
      const inputs = [];
      function consume(path) {
        try { unlinkSync(path); return true; }
        catch (error) {
          if (['ENOENT', 'EBUSY', 'EPERM'].includes(error.code)) return false;
          throw error;
        }
      }
      pi.on('input', event => {
        lastInput = event.text;
        inputs.push({ source: event.source, text: event.text, streamingBehavior: event.streamingBehavior ?? null });
        writeFileSync(paths.events, JSON.stringify(inputs));
      });
      pi.on('session_start', (_event, ctx) => {
        ctx.ui.setWidget('fixture-query', instance => {
          tui = instance;
          return { render: () => [], invalidate: () => {} };
        });
        process.stdout.write('\x1b]10;#aabbcc\x07\x1b]11;#1a2b3c\x07');
        writeFileSync(paths.ready, String(process.pid));
        timer = setInterval(() => {
          if (ctx.isIdle() && consume(paths.go)) pi.sendUserMessage('fixture request');
          if (ctx.isIdle() && consume(paths.command)) {
            ctx.ui.setEditorText('/session');
            process.stdin.emit('data', Buffer.from('\r'));
            setTimeout(() => writeFileSync(paths.commandDone, ctx.ui.getEditorText()), 100);
          }
          if (ctx.isIdle() && consume(paths.submit)) {
            ctx.ui.setEditorText('interactive fixture request');
            process.stdin.emit('data', Buffer.from('\r'));
          }
          if (consume(paths.stream)) {
            ctx.ui.setEditorText('steering fixture request');
            process.stdin.emit('data', Buffer.from('\r'));
          }
          if (consume(paths.followUp)) {
            ctx.ui.setEditorText('follow-up fixture request');
            process.stdin.emit('data', Buffer.from('\x11'));
          }
          if (ctx.isIdle() && consume(paths.quick)) {
            ctx.ui.setEditorText('quick fixture request');
            process.stdin.emit('data', Buffer.from('\r'));
          }
          if (consume(paths.query)) {
            void tui.queryTerminalColors({ timeoutMs: 1000 }).then(colors => {
              writeFileSync(paths.theme, JSON.stringify({ appearance: ctx.ui.theme.appearance, text: ctx.ui.theme.colors.text, userMessageBg: ctx.ui.theme.colors.userMessageBg }));
              writeFileSync(paths.color, JSON.stringify(colors));
            });
          }
          if (consume(paths.input)) {
            ctx.ui.setEditorText('fixture-');
            process.stdin.emit('data', Buffer.from('x'));
            setTimeout(() => writeFileSync(paths.key, ctx.ui.getEditorText()), 50);
          }
          if (existsSync(paths.quit)) { clearInterval(timer); ctx.shutdown(); }
        }, 100);
      });
      pi.on('agent_start', async () => {
        if (lastInput !== 'interactive fixture request') return;
        writeFileSync(paths.running, 'running');
        while (!consume(paths.release)) await new Promise(resolve => setTimeout(resolve, 50));
      });
      pi.on('agent_settled', () => writeFileSync(paths.done, lastInput));
      pi.on('session_shutdown', () => { clearInterval(timer); });
    }
  `;
  writeFileSync(fixturePath, fixture);
  const notifyPath = join(agentDir, 'extensions/notify.ts');
  const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir,
    settingsManager: sdk.SettingsManager.create(root, agentDir), additionalExtensionPaths: [notifyPath],
    noSkills: true, noPromptTemplates: true });
  await loader.reload();
  const extensionPaths = loader.getExtensions().extensions.map(extension => extension.path);
  assert.equal(extensionPaths.filter(path => path === notifyPath).length, 1);
  assert.ok(extensionPaths.indexOf(notifyPath) < extensionPaths.indexOf(fixturePath));
  const pwsh = execFileSync('mise', ['which', 'pwsh'], { encoding: 'utf8' }).trim();
  const assignments = { homePath: directory, agentDir, nodePath: process.execPath,
    cliPath: join(packageRoot, 'dist/bundle/cli.js'), pwshPath: pwsh,
    windowTitle: `pi-notify-test-${Date.now()}-${process.pid}`,
    readyPath: paths.ready, goPath: paths.go, donePath: paths.done, queryPath: paths.query,
    colorPath: paths.color, themePath: paths.theme, inputPath: paths.input, keyPath: paths.key,
    commandPath: paths.command, commandDonePath: paths.commandDone, submitPath: paths.submit,
    runningPath: paths.running, streamPath: paths.stream, followUpPath: paths.followUp,
    releasePath: paths.release, quickPath: paths.quick, eventsPath: paths.events, quitPath: paths.quit };
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  const prefix = Object.entries(assignments).map(([name, value]) => `$${name} = ${literal(value)};`).join('\n');
  const driver = prefix + `\n& ([scriptblock]::Create([IO.File]::ReadAllText(${literal(join(root, 'tests/support/notification-window.ps1'))})))`;
  const encoded = Buffer.from(driver, 'utf16le').toString('base64');
  let result;
  try {
    result = await promisify(execFile)('mise.exe', ['exec', '--', 'pwsh', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 110000 });
  } catch (error) {
    assert.fail(`driver failed in ${directory}: code=${error.code} killed=${error.killed} signal=${error.signal}\nstdout=${error.stdout}\nstderr=${error.stderr}`);
  }
  assert.match(result.stdout, /minimized interactive prompts, preserved other windows, and restored on completion/);
  assert.deepEqual(JSON.parse(readFileSync(paths.events, 'utf8')), [
    { source: 'extension', text: 'fixture request', streamingBehavior: null },
    { source: 'extension', text: 'fixture request', streamingBehavior: null },
    { source: 'interactive', text: 'interactive fixture request', streamingBehavior: null },
    { source: 'interactive', text: 'steering fixture request', streamingBehavior: 'steer' },
    { source: 'interactive', text: 'follow-up fixture request', streamingBehavior: 'followUp' },
    { source: 'interactive', text: 'quick fixture request', streamingBehavior: null },
  ]);
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), settings);
});
