const test = require('node:test');
const assert = require('node:assert/strict');

let handler;
let generate;
let finish;
let generationSignal;
const calls = [];
for (const [name, exports] of [
  ['@azure/functions', { app: {
    storageQueue: (_name, config) => { handler = config.handler; },
    timer() {},
  } }],
  ['../src/lib/sql', {}],
  ['../src/lib/treePopulateGeneration', {
    generateTreeNodesFromDescription: async (_tree, _progress, signal) => {
      generationSignal = signal;
      return generate(signal);
    },
  }],
  ['../src/lib/treePopulateJob', {
    claimJob: async () => ({ name: 'Tree', description: 'Description', attemptToken: 'token' }),
    renewJob: async () => { calls.push('renew'); },
    finishJob: async (_id, _token, nodes, signal) => {
      calls.push('finish');
      return finish(nodes, signal);
    },
    releaseJob: async () => { calls.push('release'); },
    markFailed: async (_id, _token, summary) => { calls.push(['failed', summary]); },
  }],
]) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
require('../src/functions/treePopulateWorker');

const jobId = 'c125d350-4cae-4ad4-a69c-419324125e00';
const context = { log() {}, warn() {}, error() {}, triggerMetadata: { dequeueCount: 1 } };
const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

test.beforeEach(() => {
  calls.length = 0;
  generate = async () => [];
  finish = async () => 0;
  generationSignal = undefined;
});

test('fails at nine minutes even if generation does not settle, without insertion or retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let resolveGeneration;
  generate = () => new Promise((resolve) => { resolveGeneration = resolve; });
  const running = handler({ jobId }, context);
  await flush();
  t.mock.timers.tick(539_999);
  await flush();
  assert.equal(generationSignal.aborted, false);
  assert.equal(calls.some(Array.isArray), false);
  t.mock.timers.tick(1);
  await running;
  assert.equal(generationSignal.aborted, true);
  assert.deepEqual(calls.filter(Array.isArray), [
    ['failed', 'Tree population exceeded the 9-minute time limit. Please try again with a smaller tree description.'],
  ]);
  assert.ok(!calls.includes('finish'));
  assert.ok(!calls.includes('release'));
  const count = calls.length;
  resolveGeneration([]);
  await flush();
  t.mock.timers.tick(600_000);
  await flush();
  assert.equal(calls.length, count);
});

test('waits for SQL cancellation cleanup before marking the job failed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let rollback;
  finish = async (_nodes, signal) => {
    await new Promise((resolve) => { rollback = resolve; });
    calls.push('rollback');
    signal.throwIfAborted();
  };
  const running = handler({ jobId }, context);
  await flush();
  assert.ok(calls.includes('finish'));
  t.mock.timers.tick(540_000);
  await flush();
  assert.equal(calls.some(Array.isArray), false);
  rollback();
  await running;
  assert.equal(calls.at(-2), 'rollback');
  assert.equal(calls.at(-1)[0], 'failed');
});

test('successful jobs clear the deadline and retain normal completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  await handler({ jobId }, context);
  t.mock.timers.tick(600_000);
  assert.deepEqual(calls, ['finish']);
  assert.equal(generationSignal.aborted, false);
});

test('ordinary failures still release for retry and fail on the final attempt', async () => {
  generate = async () => { throw new Error('Model unavailable'); };
  await assert.rejects(handler({ jobId }, context), /Model unavailable/);
  assert.deepEqual(calls, ['release']);
  calls.length = 0;
  await assert.rejects(handler({ jobId }, { ...context, triggerMetadata: { dequeueCount: 5 } }), /Model unavailable/);
  assert.deepEqual(calls, [['failed', 'Tree population failed after multiple attempts.']]);
});
