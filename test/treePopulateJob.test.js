const test = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
let onQuery;
const sqlPath = require.resolve('../src/lib/sql');
require.cache[sqlPath] = { id: sqlPath, filename: sqlPath, loaded: true, exports: {
  getRequiredApplicationIdentifier: () => 'test-app',
  withSqlConnection: async (callback) => callback(),
  sql: {
    Int: 'Int', UniqueIdentifier: 'UniqueIdentifier', Bit: 'Bit', NVarChar: () => 'NVarChar',
    Transaction: class {
      async begin() { calls.push('begin'); }
      async commit() { calls.push('commit'); }
      async rollback() { calls.push('rollback'); }
    },
    Request: class {
      input() { return this; }
      async query(query) {
        calls.push(query);
        onQuery(query);
        return { recordset: [{ treeId: 1, sameDescription: 1, maxDepth: 3, id: 2 }], rowsAffected: [1] };
      }
    },
  },
} };
const { finishJob } = require('../src/lib/treePopulateJob');
const nodes = [{ title: 'Root', children: [{ title: 'Area', children: [
  { title: 'Topic', children: [{ title: 'Leaf', notes: 'Guidance.' }] },
] }] }];

test.beforeEach(() => { calls.length = 0; onQuery = () => {}; });

test('cancellation during insertion rolls back without committing partial nodes or success', async () => {
  const controller = new AbortController();
  onQuery = (query) => {
    if (query.includes('INSERT dbo.tree_nodes')) controller.abort(new Error('Deadline exceeded'));
  };
  await assert.rejects(finishJob('job', 'token', nodes, controller.signal), /Deadline exceeded/);
  assert.equal(calls.at(-1), 'rollback');
  assert.ok(!calls.includes('commit'));
  assert.ok(!calls.some((query) => query.includes("status = 'succeeded'")));
});

test('cancellation during completion rolls back the success update too', async () => {
  const controller = new AbortController();
  onQuery = (query) => {
    if (query.includes("status = 'succeeded'")) controller.abort(new Error('Deadline exceeded'));
  };
  await assert.rejects(finishJob('job', 'token', nodes, controller.signal), /Deadline exceeded/);
  assert.equal(calls.at(-1), 'rollback');
  assert.ok(!calls.includes('commit'));
});

test('normal insertion still commits and returns the total node count', async () => {
  assert.equal(await finishJob('job', 'token', nodes, new AbortController().signal), 4);
  assert.equal(calls.at(-1), 'commit');
});
