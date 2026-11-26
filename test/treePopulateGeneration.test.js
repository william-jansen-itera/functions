const test = require('node:test');
const assert = require('node:assert/strict');
const modelRequests = [];
let onModelRequest = () => {};
for (const [name, exports] of [
  ['@azure/ai-projects', { AIProjectClient: class {
    getOpenAIClient() {
      return { responses: { create: async (request, options) => {
        modelRequests.push(request);
        const override = onModelRequest(options, request);
        if (override) return override;
        return { output_text: JSON.stringify(request.text.format.name === 'generated_root_titles'
          ? { declaredRootCount: 1, rootTitles: ['Root'] }
          : { children: [{ title: 'Area', children: [{ title: 'Topic', children: [{ title: 'Leaf', notes: 'Specific guidance.' }] }] }] }) };
      } } };
    }
  } }],
  ['@azure/identity', { DefaultAzureCredential: class {} }],
]) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const { generateTreeNodesFromDescription, validateNode, validateRoots } = require('../src/lib/treePopulateGeneration');

test('accepts a four-level branch and preserves a leaf note', () => {
  const root = validateNode({
    title: 'Root',
    children: [{ title: 'Area', children: [{ title: 'Topic', children: [{ title: 'Leaf', notes: 'Specific guidance.' }] }] }],
  }, 0);

  assert.equal(root.children[0].children[0].children[0].notes, 'Specific guidance.');
});

test('cancellation is passed to the model and prevents further branches and progress', async (t) => {
  const originalEndpoint = process.env.AZURE_AI_PROJECT_ENDPOINT;
  const originalModel = process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME;
  t.after(() => {
    onModelRequest = () => {};
    for (const [key, value] of [
      ['AZURE_AI_PROJECT_ENDPOINT', originalEndpoint],
      ['AZURE_AI_MODEL_DEPLOYMENT_NAME', originalModel],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.AZURE_AI_PROJECT_ENDPOINT = 'https://project.example';
  process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME = 'gpt-4.1';
  const controller = new AbortController();
  modelRequests.length = 0;
  onModelRequest = ({ signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort(new Error('Deadline exceeded'));
  };
  let progress = false;
  await assert.rejects(generateTreeNodesFromDescription(
    { name: 'Tree', description: 'Root' }, async () => { progress = true; }, controller.signal,
  ), /Deadline exceeded/);
  assert.equal(modelRequests.length, 1);
  assert.equal(progress, false);
});

test('rejects malformed or oversized branches before SQL insertion', () => {
  assert.throws(() => validateNode({ title: 'Root', children: [] }, 0));
  assert.throws(() => validateNode({ title: 'Leaf', notes: 'Note', children: [] }, 3));
  assert.throws(() => validateNode({ title: 'Root', children: Array(9).fill({ title: 'Area' }) }, 0));
});

test('root titles honor declared count and uniqueness', () => {
  assert.deepEqual(validateRoots({ rootTitles: ['A', 'B'], declaredRootCount: 2 }), ['A', 'B']);
  assert.throws(() => validateRoots({ rootTitles: ['A', 'A'], declaredRootCount: 2 }));
  assert.throws(() => validateRoots({ rootTitles: ['A'], declaredRootCount: 2 }));
});

test('GPT-5.4 root and branch requests enable medium reasoning without changing GPT-4.1 generation', async (t) => {
  const keys = ['AZURE_AI_PROJECT_ENDPOINT', 'AZURE_AI_MODEL_DEPLOYMENT_NAME'];
  const original = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (original[index] === undefined) delete process.env[key];
    else process.env[key] = original[index];
  }));
  process.env.AZURE_AI_PROJECT_ENDPOINT = 'https://project.example';
  const requestsByModel = [];
  for (const model of ['gpt-4.1', 'gpt-5.4']) {
    modelRequests.length = 0;
    process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME = model;
    const nodes = await generateTreeNodesFromDescription({ name: 'Knowledge', description: 'One overall area: Root.' });
    assert.equal(nodes[0].children[0].children[0].children[0].notes, 'Specific guidance.');
    assert.equal(modelRequests.length, 2);
    for (const request of modelRequests) {
      assert.equal(request.model, model);
      if (model === 'gpt-5.4') assert.deepEqual(request.reasoning, { effort: 'medium' });
      else assert.ok(!Object.hasOwn(request, 'reasoning'));
    }
    requestsByModel.push(modelRequests.map(({ model, reasoning, ...rest }) => rest));
  }
  assert.deepEqual(requestsByModel[0], requestsByModel[1]);
});
test('logs each model call with timing, usage, and invalid-output retries', async (t) => {
  const originalEndpoint = process.env.AZURE_AI_PROJECT_ENDPOINT;
  const originalModel = process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME;
  t.after(() => {
    onModelRequest = () => {};
    for (const [key, value] of [
      ['AZURE_AI_PROJECT_ENDPOINT', originalEndpoint],
      ['AZURE_AI_MODEL_DEPLOYMENT_NAME', originalModel],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.AZURE_AI_PROJECT_ENDPOINT = 'https://project.example';
  process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME = 'gpt-4.1';
  let first = true;
  onModelRequest = () => {
    if (!first) return null;
    first = false;
    return { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 10, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 } }, output_text: '{"rootTitles"' };
  };
  const logs = [];
  const warnings = [];
  await generateTreeNodesFromDescription({ name: 'Tree', description: 'Root' }, async () => {}, undefined,
    { log: (message) => logs.push(message), warn: (message) => warnings.push(message) });
  assert.match(logs.join('\n'), /Model call roots attempt 1\/2 returned in \d+ ms \(status=incomplete, incompleteReason=max_output_tokens, inputTokens=10, outputTokens=20, reasoningTokens=5/);
  assert.match(warnings[0], /Model call roots attempt 1\/2 produced invalid output/);
  assert.ok(logs.some((message) => message.startsWith('Model call roots attempt 2/2 started')));
  assert.ok(logs.some((message) => message.startsWith('Model call branch 1/1 attempt 1/2 returned')));
  assert.ok(logs.some((message) => /^Branch 1\/1 has 4 nodes/.test(message)));
});

function useModelEnv(t) {
  const originalEndpoint = process.env.AZURE_AI_PROJECT_ENDPOINT;
  const originalModel = process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME;
  t.after(() => {
    onModelRequest = () => {};
    for (const [key, value] of [
      ['AZURE_AI_PROJECT_ENDPOINT', originalEndpoint],
      ['AZURE_AI_MODEL_DEPLOYMENT_NAME', originalModel],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.AZURE_AI_PROJECT_ENDPOINT = 'https://project.example';
  process.env.AZURE_AI_MODEL_DEPLOYMENT_NAME = 'gpt-4.1';
}

const rootTitlesResponse = (titles) => ({ output_text: JSON.stringify({ declaredRootCount: titles.length, rootTitles: titles }) });
const branchResponse = (area) => ({ output_text: JSON.stringify({ children: [{ title: area, children: [{ title: 'Topic', children: [{ title: 'Leaf', notes: 'Guidance.' }] }] }] }) });
const rootOf = (request) => /Fixed root title: (.+)\./.exec(request.input[0].content)[1];
const flushMicrotasks = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

test('branch calls run at most four at a time and keep root order', async (t) => {
  useModelEnv(t);
  const titles = ['A', 'B', 'C', 'D', 'E', 'F'];
  const pending = new Map();
  let active = 0;
  let maxActive = 0;
  onModelRequest = (_options, request) => {
    if (request.text.format.name === 'generated_root_titles') return rootTitlesResponse(titles);
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => pending.set(rootOf(request), () => { active -= 1; resolve(branchResponse(`${rootOf(request)} area`)); }));
  };
  let progress = 0;
  const generation = generateTreeNodesFromDescription({ name: 'Tree', description: 'Six areas' }, async () => { progress += 1; });
  await flushMicrotasks();
  assert.deepEqual([...pending.keys()], ['A', 'B', 'C', 'D']);
  for (const title of ['D', 'C', 'B', 'A', 'F', 'E']) {
    while (!pending.has(title)) await flushMicrotasks();
    pending.get(title)();
    pending.delete(title);
    await flushMicrotasks();
  }
  const nodes = await generation;
  assert.equal(maxActive, 4);
  assert.equal(progress, 6);
  assert.deepEqual(nodes.map((node) => node.title), titles);
  assert.deepEqual(nodes.map((node) => node.children[0].title), titles.map((title) => `${title} area`));
});

test('a failed branch cancels in-flight siblings and starts no further branches', async (t) => {
  useModelEnv(t);
  const titles = ['A', 'B', 'C', 'D', 'E', 'F'];
  const started = [];
  const cancelled = [];
  const failB = {};
  onModelRequest = ({ signal }, request) => {
    if (request.text.format.name === 'generated_root_titles') return rootTitlesResponse(titles);
    const root = rootOf(request);
    started.push(root);
    return new Promise((resolve, reject) => {
      let settled = false;
      if (root === 'B') failB.reject = (error) => { settled = true; reject(error); };
      signal.addEventListener('abort', () => {
        if (settled) return;
        cancelled.push(root);
        reject(signal.reason);
      }, { once: true });
    });
  };
  const generation = generateTreeNodesFromDescription({ name: 'Tree', description: 'Six areas' }, async () => {});
  await flushMicrotasks();
  failB.reject(new Error('Model unavailable'));
  await assert.rejects(generation, /Model unavailable/);
  assert.deepEqual(started, ['A', 'B', 'C', 'D']);
  assert.deepEqual(cancelled.sort(), ['A', 'C', 'D']);
});
