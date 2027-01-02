import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { aiRoot, sdk } from './support/pi-runtime.mjs';

const { fauxProvider, fauxAssistantMessage: reply, fauxToolCall } =
  await import(pathToFileURL(join(aiRoot, 'dist/providers/faux.js')));
const extension = fileURLToPath(new URL('../agent/extensions/restore-pi-sessions.ts', import.meta.url));
const script = fileURLToPath(new URL('../tools/restore-pi-sessions.ps1', import.meta.url));
const powerShell = execFileSync('mise', ['which', 'pwsh'], { encoding: 'utf8' }).trim();
const literal = value => "'" + value.replaceAll(/['‘’‚‛]/g, '$&$&') + "'";
const shutdown = Date.UTC(2026, 1, 1);

function fixture(t) {
  const root = resolve(mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-restore-sessions-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  const state = join(root, 'restore-pi-sessions');
  const capture = join(root, 'terminal.jsonl');
  mkdirSync(sessions);
  const records = () => existsSync(state) ? readdirSync(state).map(file => join(state, file)) : [];
  function session(id, cwd = root) {
    const path = join(sessions, id + '.jsonl');
    writeFileSync(path, JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\nnot parsed: history\n');
    return { path, id };
  }
  let next = 0;
  function track(saved, { last = -1000, since = -60000, closed = false } = {}) {
    mkdirSync(state, { recursive: true });
    const record = join(state, ++next + (closed ? '.closed.json' : '.json'));
    writeFileSync(record, JSON.stringify({ ...saved, since: shutdown + since }));
    const time = new Date(shutdown + last);
    utimesSync(record, time, time);
    return record;
  }
  function run({ at = shutdown, clean = true, previous = 1074, exitCode = 0, env = {} } = {}) {
    rmSync(capture, { force: true });
    const command = `function Get-WinEvent {
      $end = [DateTimeOffset]::FromUnixTimeMilliseconds(${at}).UtcDateTime
      [pscustomobject]@{ Id=20; TimeCreated=$end.AddMinutes(1); Properties=@(@{ Value=$${clean} }) }
      [pscustomobject]@{ Id=${previous}; TimeCreated=$end }
    }
    function journalctl {
      $global:LASTEXITCODE = 0
      if ($args -contains '--list-boots') {
        '[{"index":-1,"boot_id":"abc"},{"index":0,"first_entry":${(at + 60000) * 1000}}]'
        return
      }
      if ($args -notcontains '--boot=abc') { throw 'Wrong boot' }
      ${previous === 1074 ? `'{"MESSAGE_ID":"98268866d1d54a499c4e98921d93bc40","__REALTIME_TIMESTAMP":"${at * 1000}"}'` : ''}
      ${clean ? `'{"MESSAGE_ID":"d93fb3c9c24d451a97cea615ce59c00b"}'` : ''}
    }
    function ${process.platform === 'linux' ? 'systemd-run' : 'wt.exe'} {
      [IO.File]::AppendAllText(${literal(capture)}, (ConvertTo-Json -InputObject @($args) -Compress) + "\n")
      $global:LASTEXITCODE = ${exitCode}
    }
    & ${literal(script)} -AgentDirectory ${literal(root)}`;
    const result = spawnSync(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')], {
      encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env },
    });
    assert.ifError(result.error);
    const calls = existsSync(capture) ? readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { ...result, calls };
  }
  return { root, sessions, records, session, track, run };
}

function commands(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.calls.map(args => {
    if (process.platform === 'linux') {
      assert.ok(args.includes('--expand-environment=no'));
      assert.ok(args.includes('--user'));
      return args.slice(args.indexOf('wezterm'));
    }
    assert.equal(args.length, 9);
    assert.deepEqual(args.slice(0, 8), ['-w', 'new', 'new-tab', powerShell, '-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand']);
    return Buffer.from(args[8], 'base64').toString('utf16le');
  });
}

function assertSession(command, cwd, path) {
  if (process.platform === 'linux') {
    const mise = execFileSync('which', ['mise'], { encoding: 'utf8' }).trim();
    assert.deepEqual(command, ['wezterm', 'start', '--always-new-process', '--cwd', cwd,
      '--', mise, 'exec', '--', 'pi', '--session', path]);
    return;
  }
  assert.ok(command.startsWith("$ErrorActionPreference = 'Stop'; "));
  assert.ok(command.includes('Set-Location -LiteralPath ' + literal(cwd) + ';'), command);
  assert.ok(command.endsWith(' exec -- pi --session ' + literal(path)), command);
}

test('restores every open interval covering shutdown once, not recent files or stale windows', t => {
  const f = fixture(t);
  const paths = Array.from({ length: 7 }, (_, index) => {
    const saved = f.session(String(index));
    f.track(saved, { last: -1000 - index * 1000 });
    return saved.path;
  });
  f.track(f.session('0'), { last: -9000 });
  f.track(f.session('stale'), { last: -60000 });
  f.track(f.session('closed'), { last: -50, closed: true });
  f.track(f.session('late'), { since: 50, last: 60 });
  f.track(f.session('missing-cwd', join(f.root, 'removed')));
  const removed = f.session('deleted');
  f.track(removed);
  rmSync(removed.path);
  f.session('not-active');

  const selected = commands(f.run());
  assert.equal(selected.length, paths.length);
  paths.forEach((path, index) => assertSession(selected[index], f.root, path));
  assert.deepEqual(f.records(), []);
  assert.deepEqual(commands(f.run()), []);
});

test('a window closed during shutdown still qualifies, but not a session already reopened on this boot', t => {
  const f = fixture(t);
  const cwd = join(f.root, "person's project [x]; $value 日本語");
  mkdirSync(cwd);
  const saved = f.session("person’s [x]; $value 日本語", cwd);
  f.track(saved, { last: 1200, closed: true });
  const manual = f.session('manual');
  f.track(manual);
  const live = f.track(manual, { since: 75000, last: 80000 });
  const result = f.run();
  const selected = commands(result);
  assert.equal(selected.length, 1);
  assertSession(selected[0], cwd, saved.path);
  if (process.platform === 'win32') {
    assert.ok(result.calls[0].every(argument => !argument.includes(cwd) && !argument.includes(saved.path)));
  }
  assert.deepEqual(f.records(), [live]);
});

test('no fallback without activity or a confirmed shutdown on the immediately previous boot', t => {
  const f = fixture(t);
  const saved = f.session('recent');
  assert.deepEqual(commands(f.run()), []);
  f.track(saved);
  assert.deepEqual(commands(f.run({ clean: false })), []);
  assert.deepEqual(commands(f.run({ previous: 20 })), []);
});

test('rejects a replaced session rather than opening a different conversation', t => {
  const f = fixture(t);
  const saved = f.session('original');
  f.track({ ...saved, id: 'different' });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot read Pi session/);
  assert.deepEqual(result.calls, []);
});

test('requires mise and stops on Terminal failure without retrying or consuming the failed launch', t => {
  const f = fixture(t);
  f.track(f.session('a'));
  f.track(f.session('b'));
  const missing = f.run({ env: { PATH: f.root } });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /mise/);
  assert.deepEqual(missing.calls, []);
  const result = f.run({ exitCode: 23 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Terminal failed with exit code 23/);
  assert.equal(result.calls.length, 1);
  assert.equal(f.records().length, 2);
});

async function interactive(t, f) {
  t.mock.property(process, 'env', { ...process.env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: f.root });
  assert.equal(sdk.getAgentDir(), f.root);
  const provider = fauxProvider();
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(f.root, 'auth.json'),
    modelsPath: null, modelsStorePath: join(f.root, 'models.json'), allowModelNetwork: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const settingsManager = sdk.SettingsManager.inMemory({ extensions: [extension], defaultTools: [],
    cacheWarming: 'off', retry: { enabled: false, provider: { maxRetries: 0 } } });
  const manager = sdk.SessionManager.create(f.root, f.sessions);
  const { session } = await sdk.createAgentSession({ cwd: f.root, agentDir: f.root, modelRuntime,
    settingsManager, sessionManager: manager, model: provider.getModel() });
  const errors = [];
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    await modelRuntime.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ mode: 'tui', onError: error => errors.push(error) });
  assert.ok(session.getActiveToolNames().includes('complete_task'), JSON.stringify(errors));
  async function ask(prompt, ...responses) {
    provider.setResponses(responses);
    await session.prompt(prompt);
    assert.equal(provider.getPendingResponseCount(), 0, session.messages.at(-1)?.errorMessage);
    assert.deepEqual(errors, []);
  }
  return { ask, session, manager };
}

const complete = () => reply(fauxToolCall('complete_task', {}), { stopReason: 'toolUse' });

test('normal answers can still be pending; completion is durable only after a successful final answer',
  async t => {
    const f = fixture(t);
    const { ask, session, manager } = await interactive(t, f);
    assert.deepEqual(f.records(), []);
    await ask('plan', reply('Waiting for do.'));
    const plan = manager.getLeafId();
    assert.equal(f.records().length, 1);
    await session.reload();
    assert.equal(f.records().length, 1);
    await ask('do', complete(), () => {
      assert.equal(f.records().length, 1);
      return reply('Done.');
    });
    assert.deepEqual(f.records(), []);
    const done = sdk.SessionManager.open(manager.getSessionFile()).getLeafId();
    await session.reload();
    assert.deepEqual(f.records(), []);
    await session.navigateTree(plan);
    assert.equal(f.records().length, 1);
    await session.navigateTree(done);
    assert.deepEqual(f.records(), []);
    await ask('new request', reply('Need approval.'));
    const at = Date.now();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    const selected = commands(f.run({ at }));
    assert.equal(selected.length, 1);
    assertSession(selected[0], f.root, manager.getSessionFile());
  });

test('an interruption or failure after complete_task never commits the declaration',
  async t => {
    const f = fixture(t);
    const { ask, session } = await interactive(t, f);
    for (const stopReason of ['aborted', 'error', 'length']) {
      await ask('try', complete(), reply('partial', { stopReason, errorMessage: 'interrupted' }));
      assert.equal(f.records().length, 1);
    }
    await ask('follow up', complete(), async () => {
      await session.followUp('another request');
      return reply('Done.');
    }, reply('Waiting.'));
    await session.reload();
    assert.equal(f.records().length, 1);
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'resume' });
    assert.deepEqual(f.records(), []);
  });
