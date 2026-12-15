import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import test from 'node:test';
import settings from '../agent/settings.json' with { type: 'json' };
import { aiRoot, packageRoot, sdk } from './support/pi-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fastPath = join(root, 'agent/extensions/fast-mode/index.ts');
const compactionPath = join(root, 'agent/extensions/custom-compaction/index.ts');
const { loadExtensions } = await import(pathToFileURL(join(packageRoot, 'dist/core/extensions/loader.js')));
const openai = await import(pathToFileURL(join(aiRoot, 'dist/api/openai-responses.js')));
const codex = await import(pathToFileURL(join(aiRoot, 'dist/api/openai-codex-responses.js')));
const codexToken = `header.${Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: 'offline-account' },
})).toString('base64url')}.signature`;
const modelId = settings.defaultModel;
const userMessage = { role: 'user', content: 'offline request', timestamp: 1 };

async function requestBody(request) {
  const bytes = Buffer.from(await request.arrayBuffer());
  return JSON.parse((request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString());
}

function completed(serviceTier, item = { type: 'message', id: 'offline-message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'offline response', annotations: [] }] }) {
  const events = [
    { type: 'response.created', response: { id: 'offline-response' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'offline-response', status: 'completed', service_tier: serviceTier,
      output: [item], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function fixture(t, paths = [fastPath]) {
  const dir = mkdtempSync('C:/dev/tmp/pi-fast-mode-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const loaded = await loadExtensions(paths, dir);
  assert.deepEqual(loaded.errors, []);
  const auth = { type: 'oauth', refresh: 'offline-refresh', expires: 9999999999999 };
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({
    openai: { ...auth, access: 'offline-access' }, 'openai-codex': { ...auth, access: codexToken },
  }));
  const runtime = await sdk.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
    allowModelNetwork: false });
  const registry = new sdk.ModelRegistry(runtime);
  const models = {
    openai: registry.find('openai', modelId),
    'openai-codex': registry.find('openai-codex', modelId),
  };
  assert.ok(models.openai && models['openai-codex']);
  let level = 'max';
  loaded.runtime.getThinkingLevel = () => level;
  loaded.runtime.getSettings = () => ({});
  const handler = loaded.extensions.find(extension => extension.handlers.has('before_provider_request'))
    ?.handlers.get('before_provider_request')[0];
  return { dir, loaded, runtime, registry, models, handler, setLevel: value => { level = value; } };
}

test('priority applies at every thinking level only to matching model, provider and API requests', async t => {
  const f = await fixture(t);
  const model = f.models.openai;
  const payload = { model: modelId, input: ['unchanged'], store: false };
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    f.setLevel(level);
    assert.deepEqual(f.handler({ payload }, { model }), { ...payload, service_tier: 'priority' }, level);
  }
  assert.equal(Object.hasOwn(payload, 'service_tier'), false);
  for (const other of [undefined, { ...model, id: 'other' }, { ...model, provider: 'other' },
    { ...model, api: 'other' }]) {
    assert.equal(f.handler({ payload }, { model: other }), undefined);
  }
  assert.equal(f.handler({ payload: { model: 'other' } }, { model: { ...model, id: 'other' } }), undefined);
  for (const other of [null, 'text', [], { model: 'other' }, {}]) {
    assert.equal(f.handler({ payload: other }, { model }), undefined);
  }
  assert.deepEqual(f.handler({ payload: { ...payload, service_tier: 'default' } }, { model }),
    { ...payload, service_tier: 'priority' });
});

test('native OpenAI and Codex transports retain the hook after cross-provider routing', async t => {
  const f = await fixture(t);
  const requests = [];
  const fetch = async (url, options) => {
    const request = new Request(url, options);
    const body = await requestBody(request);
    requests.push({ host: new URL(request.url).host, body });
    return completed(body.service_tier);
  };
  const cases = [
    ['openai', 'openai', 'max'], ['openai', 'openai-codex', 'max'],
    ['openai-codex', 'openai', 'max'], ['openai-codex', 'openai-codex', 'max'],
    ['openai', 'openai-codex', 'high'], ['openai-codex', 'openai', 'off'],
  ];
  for (const [selected, target, level] of cases) {
    f.setLevel(level);
    const api = target === 'openai' ? openai : codex;
    const result = await api.streamSimple(f.models[target], { systemPrompt: 'offline', messages: [userMessage] }, {
      apiKey: target === 'openai' ? 'offline-openai' : codexToken,
      fetch, transport: 'sse', reasoning: level, maxRetries: 0,
      onPayload: payload => f.handler({ payload }, { model: f.models[selected] }),
    }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    assert.equal(requests.at(-1).host, target === 'openai' ? 'api.openai.com' : 'chatgpt.com');
    assert.equal(requests.at(-1).body.model, modelId);
    assert.equal(requests.at(-1).body.service_tier, 'priority');
  }
  assert.equal(requests.length, cases.length);
});

test('custom compaction keeps the same policy after routing to Codex', async t => {
  const f = await fixture(t, [fastPath, compactionPath]);
  const handler = f.loaded.extensions.find(extension => extension.handlers.has('session_before_compact'))
    .handlers.get('session_before_compact')[0];
  const bodies = [];
  const fetch = async (url, options) => {
    const request = new Request(url, options);
    assert.equal(new URL(request.url).host, 'chatgpt.com');
    const body = await requestBody(request);
    bodies.push(body);
    return completed(body.service_tier);
  };
  const ctx = {
    model: f.models.openai,
    modelRegistry: { streamSimple: (_model, context, options) => codex.streamSimple(f.models['openai-codex'], context,
      { ...options, fetch, apiKey: codexToken, transport: 'sse', maxRetries: 0 }) },
    ui: { notify: message => assert.fail(message) },
  };
  const preparation = { messagesToSummarize: [userMessage], turnPrefixMessages: [], firstKeptEntryId: 'keep',
    tokensBefore: 100, settings: { reserveTokens: 0 } };
  for (const level of ['max', 'high']) {
    f.setLevel(level);
    const result = await handler({ preparation, reason: 'manual', signal: new AbortController().signal }, ctx);
    assert.equal(result.compaction.summary, 'offline response');
    assert.equal(bodies.at(-1).service_tier, 'priority');
    assert.equal(bodies.at(-1).reasoning?.effort, undefined);
  }
});

test('restored Astra sessions keep Persistent and priority through a clock call on either provider', async t => {
  const f = await fixture(t);
  const pkg = 'npm/node_modules/pi-codex-persistent';
  cpSync(join(sdk.getAgentDir(), pkg), join(f.dir, pkg), { recursive: true });
  for (const file of ['pi-codex-persistent.enabled', 'pi-codex-persistent.json']) {
    cpSync(join(root, 'agent', file), join(f.dir, file));
  }
  t.mock.property(process, 'env', { ...process.env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: f.dir });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = await requestBody(new Request(url, options));
    bodies.push(body);
    return completed(body.service_tier, bodies.length === 1 ? {
      type: 'function_call', id: 'fc_clock', call_id: 'call_clock', name: 'persistent_clock', arguments: '{}',
      status: 'completed',
    } : undefined);
  });
  for (const model of Object.values(f.models)) {
    bodies.length = 0;
    const settingsManager = sdk.SettingsManager.inMemory({ packages: settings.packages, extensions: [fastPath],
      defaultTools: [], transport: 'sse', cacheWarming: 'off', retry: { enabled: false } });
    const sessionManager = sdk.SessionManager.inMemory(f.dir);
    sessionManager.appendModelChange(model.provider, model.id);
    sessionManager.appendThinkingLevelChange('max');
    sessionManager.appendMessage(userMessage);
    const { session } = await sdk.createAgentSession({ cwd: f.dir, agentDir: f.dir, modelRuntime: f.runtime,
      settingsManager, sessionManager });
    t.after(() => session.dispose());
    const errors = [];
    await session.bindExtensions({ onError: error => errors.push(error) });
    assert.equal(session.model.provider, model.provider);
    await session.prompt('check the clock');
    assert.deepEqual(errors, []);
    assert.equal(session.getLastAssistantText(), 'offline response', session.messages.at(-1).errorMessage);
    assert.equal(bodies.length, 2);
    for (const body of bodies) {
      assert.equal(body.service_tier, 'priority');
      assert.equal(body.reasoning.effort, 'disabled');
      assert.ok(body.input.some(item => item.tools?.some(tool => tool.name === 'persistent_clock')));
      assert.ok(body.input.some(item => item.role === 'developer' && item.content.includes('Persistent mode')));
      assert.ok(!body.input.some(item => item.type === 'configuration_update' && item.reasoning?.effort));
    }
    const result = bodies[1].input.find(item => item.type === 'function_call_output');
    assert.ok(JSON.parse(result.output).remainingSeconds > 0);
  }
});
