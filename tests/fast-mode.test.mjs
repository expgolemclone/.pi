import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import test from 'node:test';
import settings from '../agent/settings.json' with { type: 'json' };
import { aiRoot, sdk } from './support/pi-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fastPath = join(root, 'agent/extensions/fast-mode/index.ts');
const compactionPath = join(root, 'agent/extensions/custom-compaction/index.ts');
const { InMemoryCredentialStore, InMemoryModelsStore } = await import(pathToFileURL(join(aiRoot, 'dist/index.js')));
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

async function fixture(t) {
  const dir = mkdtempSync(join(process.env.DEV_ROOT, 'tmp', 'pi-fast-mode-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = { type: 'oauth', refresh: 'offline-refresh', expires: 9999999999999 };
  const credentials = new InMemoryCredentialStore();
  await credentials.modify('openai', () => ({ ...auth, access: 'offline-access' }));
  await credentials.modify('openai-codex', () => ({ ...auth, access: codexToken }));
  const modelsStore = new InMemoryModelsStore();
  const runtime = await sdk.ModelRuntime.create({ credentials, modelsStore, modelsPath: null, allowModelNetwork: false });
  const registry = new sdk.ModelRegistry(runtime);
  const models = {
    openai: registry.find('openai', modelId),
    'openai-codex': registry.find('openai-codex', modelId),
  };
  assert.ok(models.openai && models['openai-codex']);
  return { dir, runtime, registry, models, modelsStore };
}

async function sessionFor(t, f, model, manager = sdk.SessionManager.inMemory(f.dir)) {
  const settingsManager = sdk.SettingsManager.inMemory({
    extensions: [fastPath, compactionPath], defaultTools: [], transport: 'sse',
    cacheWarming: 'off', retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { keepRecentTokens: 1 },
  });
  const { session } = await sdk.createAgentSession({ cwd: f.dir, agentDir: f.dir, modelRuntime: f.runtime,
    settingsManager, sessionManager: manager, model });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ onError: error => errors.push(error) });
  t.after(() => assert.deepEqual(errors, []));
  return session;
}

test('physical dispatch preserves native reasoning and charges the native tier even without an echo', async t => {
  const f = await fixture(t);
  f.registry.registerProvider('openai', { headers: { 'x-fixture': 'existing' } });
  await sessionFor(t, f, f.models.openai);
  const context = { messages: [userMessage] };
  for (const [id, api] of [['openai', openai], ['openai-codex', codex]]) {
    const model = f.models[id];
    for (const [index, reasoning] of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].entries()) {
      const reportedTier = [undefined, 'default', 'priority', 'flex'][index % 4];
      const requests = [];
      const options = {
        apiKey: id === 'openai' ? 'sk-offline' : codexToken, transport: 'sse', maxRetries: 0, reasoning,
        maxTokens: 4096, toolChoice: 'none',
        fetch: async (url, init) => {
          requests.push(await requestBody(new Request(url, init)));
          return completed(reportedTier);
        },
      };
      const plain = await api.streamSimple(model, context, options).result();
      const native = await api.stream(model, context, { ...options, serviceTier: 'priority' }).result();
      const actual = await f.registry.streamSimple(model, context, options).result();
      for (const result of [plain, native, actual]) assert.equal(result.stopReason, 'stop', result.errorMessage);
      assert.deepEqual(requests[2], { ...requests[0], service_tier: 'priority' }, id + ' ' + reasoning);
      assert.deepEqual(actual.usage.cost, native.usage.cost, id + ' ' + reportedTier);
    }
    await f.modelsStore.write(id, { models: [{ ...model, id: 'catalog-entry' }], lastModified: 9999999999999 });
    await f.registry.refresh({ providers: [id], allowNetwork: false });
    const other = f.registry.find(id, 'catalog-entry');
    assert.ok(other, 'fast mode must keep the live provider catalog');
    const result = await f.registry.streamSimple(other, context, {
      transport: 'sse', maxRetries: 0,
      fetch: async (url, init) => {
        const request = new Request(url, init);
        if (id === 'openai') assert.equal(request.headers.get('x-fixture'), 'existing');
        const body = await requestBody(request);
        assert.equal(body.model, other.id);
        assert.equal(body.service_tier, undefined);
        return completed();
      },
    }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const direct = await f.registry.stream(other, context, {
      transport: 'sse', maxRetries: 0, serviceTier: 'flex',
      fetch: async (url, init) => {
        const body = await requestBody(new Request(url, init));
        assert.equal(body.service_tier, 'flex');
        return completed('flex');
      },
    }).result();
    assert.equal(direct.stopReason, 'stop', direct.errorMessage);
  }
});

test('disabling fast mode on reload stops priority even if an account router retains the stream', async t => {
  const f = await fixture(t);
  const session = await sessionFor(t, f, f.models.openai);
  const router = f.registry.getProvider('openai').streamSimple;
  f.registry.registerProvider('openai', {
    api: f.models.openai.api, streamSimple: (...args) => router(...args),
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(await requestBody(new Request(url, init)));
    return completed();
  });
  await session.prompt('first');
  session.settingsManager.setExtensionPaths([compactionPath]);
  await session.reload();
  await session.prompt('second');
  assert.deepEqual(requests.map(body => body.service_tier), ['priority', undefined]);
});

for (const target of ['openai', 'openai-codex']) {
  test(`virtual routing to ${target} keeps priority on turns, compaction and tree summaries`, async t => {
    const f = await fixture(t);
    const manager = sdk.SessionManager.inMemory(f.dir);
    const first = manager.appendMessage({ ...userMessage, content: 'retain this task '.repeat(100) });
    f.runtime.registerVirtualModel({ provider: 'offline', id: 'route', name: 'Offline route',
      route: () => ({ model: f.models[target], thinkingLevel: 'off' }) });
    const session = await sessionFor(t, f, f.registry.find('offline', 'route'), manager);
    const requests = [];
    let connections = 0;
    t.mock.property(globalThis, 'WebSocket', class {
      constructor() { connections++; throw new Error('offline socket'); }
    });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const request = new Request(url, init);
      assert.equal(new URL(request.url).host, target === 'openai' ? 'api.openai.com' : 'chatgpt.com');
      requests.push(await requestBody(request));
      if (requests.length === 1) {
        return Response.json({ error: { code: 'context_length_exceeded',
          message: 'Your input exceeds the context window of this model' } }, { status: 400 });
      }
      return completed(undefined, requests.length === 2 ? {
        type: 'message', id: 'refusal', role: 'assistant', status: 'completed',
        content: [{ type: 'refusal', refusal: 'not a handoff' }],
      } : undefined);
    });
    const diagnostics = [];
    t.mock.method(process.stderr, 'write', text => { diagnostics.push(String(text)); return true; });
    await session.prompt('continue');
    assert.equal(session.model.provider, 'offline');
    assert.match(diagnostics.join(''), /refus/i);
    assert.equal(requests.length, 2, 'refused overflow summary must not trigger another turn');
    assert.ok(!manager.getEntries().some(entry => entry.type === 'compaction'));
    await session.prompt('try again');
    assert.equal(session.getLastAssistantText(), 'offline response', session.messages.at(-1).errorMessage);
    assert.match(JSON.stringify(requests[2].input), /retain this task/);
    assert.doesNotMatch(JSON.stringify(requests[2].input), /not a handoff/);
    const checkpoint = await session.compact();
    assert.equal(checkpoint.summary, 'offline response');
    assert.equal(connections, 0, 'SSE compaction must not attempt a WebSocket');
    const { summaryEntry } = await session.navigateTree(first, { summarize: true });
    assert.match(summaryEntry.summary, /offline response/);
    assert.equal(requests.length, 5);
    for (const body of requests) {
      assert.equal(body.model, modelId);
      assert.equal(body.service_tier, 'priority');
    }
    assert.deepEqual(checkpoint.usage.cost, summaryEntry.usage.cost);
  });
}

test('an account switch can dispatch the native target without using the selected provider credentials', async t => {
  const f = await fixture(t);
  const session = await sessionFor(t, f, f.models.openai);
  const target = f.models['openai-codex'];
  const dispatch = f.registry.getProvider(target.provider).streamSimple;
  f.registry.registerProvider('openai', {
    api: f.models.openai.api,
    streamSimple: (_model, context, options) => dispatch(target, context, { ...options, apiKey: codexToken }),
  });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    assert.equal(new URL(request.url).host, 'chatgpt.com');
    assert.equal(request.headers.get('authorization'), 'Bearer ' + codexToken);
    bodies.push(await requestBody(request));
    return completed('default');
  });
  await session.prompt('task');
  await session.prompt('continue');
  const checkpoint = await session.compact();
  assert.equal(checkpoint.summary, 'offline response');
  assert.equal(bodies.length, 3);
  for (const body of bodies) assert.equal(body.service_tier, 'priority');
  assert.equal(bodies.at(-1).reasoning?.effort, undefined);
});

for (const provider of ['openai', 'openai-codex']) {
  test(`Persistent keeps native prompts and priority through a clock call on restored ${provider} sessions`, async t => {
    const f = await fixture(t);
    t.mock.property(process, 'env', { ...process.env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: f.dir });
    const hasClock = body => body.input.some(item => item.tools?.some(tool => tool.name === 'persistent_clock'));
    const prompt = body => [body.instructions, body.input.filter(item => item.content !== undefined)];
    const bodies = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const body = await requestBody(new Request(url, options));
      bodies.push(body);
      const call = hasClock(body) && !body.input.some(item => item.type === 'function_call_output');
      return completed(body.service_tier, call ? {
        type: 'function_call', id: 'fc_clock', call_id: 'call_clock', name: 'persistent_clock', arguments: '{}',
        status: 'completed',
      } : undefined);
    });
    async function restored() {
      const manager = sdk.SessionManager.inMemory(f.dir);
      manager.appendModelChange(provider, modelId);
      manager.appendThinkingLevelChange('max');
      manager.appendMessage(userMessage);
      const session = await sessionFor(t, f, undefined, manager);
      assert.equal(session.model.provider, provider);
      return session;
    }

    const native = await restored();
    await native.prompt('check the clock');
    assert.equal(bodies.length, 1);
    const baseline = bodies[0];
    for (const path of ['extensions/persistent', 'pi-codex-persistent.enabled', 'pi-codex-persistent.json']) {
      cpSync(join(root, 'agent', path), join(f.dir, path), { recursive: true });
    }
    for (const fixed of [false, true]) {
      bodies.length = 0;
      const session = await restored();
      if (fixed) {
        await session.prompt('/persistent deadline 30m');
        await session.reload();
      }
      const before = Date.now();
      await session.prompt('check the clock');
      assert.equal(session.getLastAssistantText(), 'offline response', session.messages.at(-1).errorMessage);
      assert.equal(bodies.length, 2);
      for (const body of bodies) {
        assert.deepEqual(prompt(body), prompt(baseline));
        assert.equal(body.service_tier, 'priority');
        assert.equal(body.reasoning.effort, 'disabled');
        assert.ok(hasClock(body));
        assert.ok(!body.input.some(item => item.type === 'configuration_update' && item.reasoning?.effort));
      }
      const result = bodies[1].input.find(item => item.type === 'function_call_output');
      const { deadline, remainingSeconds } = JSON.parse(result.output);
      const start = Date.parse(deadline) - (fixed ? 30 * 60_000 : 24 * 3_600_000);
      assert.ok(remainingSeconds > 0 && start >= before && start <= Date.now());
    }
  });
}
