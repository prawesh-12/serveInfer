'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.EDGE_INFLIGHT_PATH = path.join(os.tmpdir(), `edge-inflight-routes-${process.pid}.json`);
process.env.EDGE_IDEMPOTENCY_TTL_MS = '60000';

const express = require('../backend/api-server/node_modules/express');
const { WorkerPoolError } = require('../backend/api-server/ipc');
const { registerInferRoutes } = require('../backend/api-server/routes/infer');

// A pool with no ready worker, which is what the api-server has while a crashed worker respawns.
const emptyPool = {
  runInference() {
    throw new WorkerPoolError('no ready workers', 'no_ready_workers', 503, { retryAfterSeconds: 1 });
  },
  runStreamingInference() {
    throw new WorkerPoolError('no ready workers', 'no_ready_workers', 503, { retryAfterSeconds: 1 });
  },
};

test.after(() => fs.rmSync(process.env.EDGE_INFLIGHT_PATH, { force: true }));

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  registerInferRoutes(app, emptyPool);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('an empty pool fails a buffered request with 503 no_ready_workers and a retry hint', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/infer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', requestId: 'routes-buffered-1' }),
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '1');
    const body = await res.json();
    assert.equal(body.error, 'no_ready_workers');
    assert.equal(body.retryAfterSeconds, 1);
  });
});

test('an empty pool ends a stream with no_ready_workers and a retry hint, so the client retries', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/infer/stream?prompt=hi&requestId=routes-stream-1`);
    const text = await res.text();
    assert.match(text, /event: error/);
    const data = JSON.parse(/data: (.*)/.exec(text)[1]);
    assert.equal(data.error, 'no_ready_workers');
    assert.equal(data.retryAfterSeconds, 1);
  });
});
