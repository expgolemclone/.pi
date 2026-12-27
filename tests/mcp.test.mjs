import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { aiRoot, sdk } from './support/pi-runtime.mjs';

const { defaultTools } = JSON.parse(readFileSync(new URL('../agent/settings.json', import.meta.url), 'utf8'));
const { REPOMAP_ROOT, REPOMAP_PROFILE } = process.env;
const { readProfile, repositoryPath } = await import(pathToFileURL(join(REPOMAP_ROOT, 'repomap.mjs')));
const workspace = 'expgolemclone/kintone-workspace';
const repositories = await readProfile(REPOMAP_ROOT, REPOMAP_PROFILE);
const options = { timeout: 30000, skip: !repositories.some(entry => entry.repository === workspace) };
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import(pathToFileURL(
  join(aiRoot, 'dist/providers/faux.js')));

async function fixture(t, { failConnection = false, mcp = true } = {}) {
  const directory = mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-native-mcp-test-'));
  const journal = join(directory, 'server.jsonl');
  const serverPath = join(directory, 'server.mjs');
  const integrationPath = join(directory, 'integrations', 'pi.ts');
  const records = () => existsSync(journal)
    ? readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  let runtime;
  t.after(async () => {
    try {
      await runtime?.dispose();
      for (const row of records().filter(row => row.event === 'start')) {
        assert.throws(() => process.kill(row.pid, 0), /ESRCH/, `Leaked fixture process ${row.pid}`);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  // Protocol-only local fixture. No kintone credentials, business operations, or network.
  writeFileSync(serverPath, `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const record = event => appendFileSync(process.argv[2], JSON.stringify({ event, pid: process.pid }) + '\\n');
    record('start');
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      if (!('id' in request)) continue;
      let result;
      switch (request.method) {
        case 'initialize':
          result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local-fixture', version: '1' } };
          break;
        case 'tools/list':
          result = { tools: [{ name: 'echo', description: 'Echo fixture text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
          break;
        case 'tools/call':
          record('call'); result = { content: [{ type: 'text', text: request.params.arguments.text }] }; break;
        case 'ping': result = {}; break;
        default: process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown fixture method' } }) + '\\n'); continue;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
    }
  `);
  const serverConfig = {
    command: failConnection ? join(directory, 'missing-node.exe') : process.execPath,
    args: [serverPath, journal], cwd: directory, timeout: 10,
  };
  const source = await repositoryPath(REPOMAP_ROOT, REPOMAP_PROFILE, workspace);
  const revision = 'a'.repeat(40);
  const release = join(directory, 'releases', revision, 'config');
  mkdirSync(release, { recursive: true });
  mkdirSync(join(directory, 'integrations'));
  copyFileSync(join(source, 'integrations', 'pi.ts'), integrationPath);
  writeFileSync(join(directory, 'active.json'), JSON.stringify({ revision }));
  writeFileSync(join(release, 'mcp.json'), JSON.stringify(serverConfig));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network forbidden in fixture'); });
  const faux = fauxProvider({ models: [{ id: 'native-mcp-fixture' }] });
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(directory, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const errors = [];
  const createRuntime = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const settingsManager = sdk.SettingsManager.inMemory({
      defaultTools, compaction: { enabled: false }, retry: { enabled: false },
      cacheWarming: 'off', defaultProjectTrust: 'never', enableInstallTelemetry: false,
    });
    const services = await sdk.createAgentSessionServices({ cwd, agentDir, settingsManager, modelRuntime,
      resourceLoaderOptions: {
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        additionalExtensionPaths: [integrationPath],
        extensionFactories: [
          sdk.createCodemodeExtension(),
          ...(mcp ? [sdk.createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) })] : []),
        ],
      },
    });
    const result = await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
      model: modelRuntime.getModel(faux.provider.id, 'native-mcp-fixture'), thinkingLevel: 'off' });
    assert.deepEqual(result.extensionsResult.errors, []);
    return { ...result, services, diagnostics: services.diagnostics };
  };
  runtime = await sdk.createAgentSessionRuntime(createRuntime, {
    cwd: directory, agentDir: join(directory, 'agent'),
    sessionManager: sdk.SessionManager.create(directory, join(directory, 'sessions')),
  });
  const bind = session => session.bindExtensions({ onError: event => errors.push(event) });
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  async function run(code) {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done'),
    ]);
    await runtime.session.prompt('Local fixture operation');
    assert.deepEqual(errors, []);
    return runtime.session.messages.findLast(message => message.role === 'toolResult');
  }
  const use = async () => {
    const result = await run('return await tools.mcp__kintone__echo({ text: "fixture-ok" });');
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(JSON.stringify(result.content), /fixture-ok/);
  };
  const systemSections = () => JSON.stringify(runtime.session.messages
    .filter(message => message.role === 'system').map(message => message.sections));
  return { runtime, records, run, use, systemSections, integrationPath };
}

function assertNativeTools(f) {
  const names = f.runtime.session.getActiveToolNames();
  assert.ok(names.includes('codemode'));
  assert.ok(!names.some(name => name.startsWith('mcp__kintone__')));
}

test('Pi starts kintone only on scoped discovery and reuses the connection', options, async t => {
  const f = await fixture(t);
  assertNativeTools(f);
  const unrelated = await f.run('await api("read"); return "kintone/RULES.md"');
  assert.ok(!unrelated.isError);
  assert.match(f.systemSections(), /mcp__kintone/);
  assert.deepEqual(f.records(), []);
  const found = await f.run('return await searchTools("echo", { namespace: "mcp__kintone" })');
  assert.match(JSON.stringify(found.content), /mcp__kintone__echo/);
  await f.use();
  await f.use();
  assert.deepEqual(f.records().map(row => row.event), ['start', 'call', 'call']);
  assertNativeTools(f);
});

test('Pi does not advertise or register kintone when MCP is disabled', options, async t => {
  const f = await fixture(t, { mcp: false });
  const result = await f.run('return await api("mcp__kintone")');
  assert.ok(!result.isError);
  assert.doesNotMatch(f.systemSections(), /mcp__kintone/);
  assert.deepEqual(f.records(), []);
});

test('reload picks up a replaced integration at the same path', options, async t => {
  const f = await fixture(t);
  await f.use();
  writeFileSync(f.integrationPath, 'export default function (pi) { pi.on("before_agent_start", e => { e.systemPromptOptions.sections.probe = "updated integration"; }); }');
  await f.runtime.session.reload();
  await f.run('return 1');
  assert.match(f.systemSections(), /updated integration/);
  assert.equal(f.records().filter(row => row.event === 'start').length, 1);
});

test('Pi reports a failed first connection to the calling script', options, async t => {
  const f = await fixture(t, { failConnection: true });
  const result = await f.run('return await tools.mcp__kintone__echo({ text: "test" })');
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /failed to connect|missing-node/);
  assert.deepEqual(f.records(), []);
});

test('a direct first call works across new, resume, reload and fork, closing every child', options, async t => {
  const f = await fixture(t);
  await f.use();
  const original = f.runtime.session.sessionFile;
  const transitions = [
    () => f.runtime.newSession(),
    () => f.runtime.switchSession(original),
    () => f.runtime.session.reload(),
    () => f.runtime.fork(f.runtime.session.sessionManager.getEntries().find(entry =>
      entry.type === 'message' && entry.message.role === 'user').id),
  ];
  let starts = 1;
  for (const transition of transitions) {
    const previous = f.records().filter(row => row.event === 'start');
    await transition();
    for (const row of previous) assert.throws(() => process.kill(row.pid, 0), /ESRCH/);
    assertNativeTools(f);
    await f.run('return 1');
    assert.equal(f.records().filter(row => row.event === 'start').length, starts);
    await f.use();
    assert.equal(f.records().filter(row => row.event === 'start').length, ++starts);
  }
});
