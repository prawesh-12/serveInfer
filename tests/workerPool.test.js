'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const { WorkerPool } = require('../backend/api-server/ipc');
const { sleep, waitFor } = require('./support');

// An AF_UNIX path must fit in 108 bytes, so these stay in /tmp with short names.
let counter = 0;
const socketPaths = [];
const pools = [];
const servers = [];

function newPrefix() {
  counter += 1;
  const prefix = `/tmp/edge-t${process.pid}-${counter}-`;
  socketPaths.push(`${prefix}0.sock`);
  return prefix;
}

function makePool(overrides = {}) {
  const pool = new WorkerPool({
    workerCount: 1,
    workerSocketPrefix: newPrefix(),
    connectTimeoutMs: 50,
    recoveryMs: 10,
    recoveryAttempts: 3,
    ...overrides,
  });
  pools.push(pool);
  return pool;
}

function listenOn(socketPath) {
  return new Promise((resolve) => {
    const server = net.createServer();
    servers.push(server);
    server.listen(socketPath, () => resolve(server));
  });
}

test.after(async () => {
  for (const pool of pools) {
    for (const worker of pool.workers.values()) {
      clearTimeout(worker.recoveryTimer);
    }
  }
  for (const server of servers) {
    await new Promise((resolve) => server.close(resolve));
  }
  for (const socketPath of socketPaths) {
    fs.rmSync(socketPath, { force: true });
  }
});

test('probing a worker fails when its socket file is not there yet', async () => {
  const pool = makePool();
  assert.equal(await pool._probeWorker(0), false);
});

test('probing a worker fails for a stale socket file that nothing is listening on', async () => {
  const pool = makePool();
  const socketPath = pool.workers.get(0).socketPath;

  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write('up'))`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));

  assert.ok(fs.existsSync(socketPath), 'the dead process left its socket file behind');
  assert.equal(await pool._probeWorker(0), false);
});

test('probing a worker succeeds when something is listening on its socket', async () => {
  const pool = makePool();
  await listenOn(pool.workers.get(0).socketPath);
  assert.equal(await pool._probeWorker(0), true);
});

test('a crashed worker stays out of the pool while its socket is dead, and acquiring throws no_ready_workers', async () => {
  const pool = makePool({ recoveryMs: 5 });
  pool._markWorkerCrashed(0, null);

  assert.equal(pool.workers.get(0).status, 'crashed');
  await sleep(40); // several recovery probes have run and failed by now
  assert.equal(pool.workers.get(0).status, 'crashed');

  assert.throws(
    () => pool._acquireWorker(),
    (err) => {
      assert.equal(err.code, 'no_ready_workers');
      assert.equal(err.statusCode, 503);
      assert.equal(err.details.retryAfterSeconds, 1);
      return true;
    }
  );
});

test('a crashed worker returns to ready once its socket accepts a connection again', async () => {
  const pool = makePool({ recoveryMs: 5 });
  await listenOn(pool.workers.get(0).socketPath);

  pool._markWorkerCrashed(0, null);
  await waitFor(() => pool.workers.get(0).status === 'ready');

  const worker = pool._acquireWorker();
  assert.equal(worker.workerId, 0);
  assert.equal(worker.recoveryAttempt, 0, 'the attempt counter was reset');
});

test('recovery probing gives up after recoveryAttempts and leaves the worker crashed', async () => {
  const pool = makePool({ recoveryMs: 5, recoveryAttempts: 2 });
  pool._markWorkerCrashed(0, null);

  await waitFor(() => pool.workers.get(0).recoveryAttempt === 2);
  await sleep(40); // long enough for a third probe, if one were ever scheduled

  assert.equal(pool.workers.get(0).recoveryAttempt, 2, 'no attempt past the cap');
  assert.equal(pool.workers.get(0).status, 'crashed');
});

test('a supervisor worker_ready message brings a crashed worker back and clears its recovery timer', async () => {
  const pool = makePool({ recoveryMs: 1000 });
  pool._markWorkerCrashed(0, null);
  assert.ok(pool.workers.get(0).recoveryTimer, 'a recovery probe was pending');

  pool.handleSupervisorMessage({ type: 'worker_ready', workerId: 0 });

  const worker = pool.workers.get(0);
  assert.equal(worker.status, 'ready');
  assert.equal(worker.recoveryTimer, null);
  assert.equal(worker.recoveryAttempt, 0);
});

test('a worker crash fails its in-flight requests with worker_crashed, status 503 and a retry hint', () => {
  const pool = makePool();
  const failures = [];
  pool.inFlight.set('req-1', { workerId: 0, fail: (err) => failures.push(err) });
  pool.inFlight.set('req-2', { workerId: 0, fail: (err) => failures.push(err) });

  pool._markWorkerCrashed(0, null);

  assert.equal(failures.length, 2, 'every request on that worker was failed');
  for (const err of failures) {
    assert.equal(err.code, 'worker_crashed');
    assert.equal(err.statusCode, 503);
    assert.equal(err.details.retryAfterSeconds, 2);
    assert.equal(err.details.workerId, 0);
  }
});

// A worker that accepts the request, then dies without answering, like kill -9 mid-decode.
function listenThenDrop(socketPath) {
  return new Promise((resolve) => {
    const server = net.createServer((conn) => conn.once('data', () => conn.destroy()));
    servers.push(server);
    server.listen(socketPath, () => resolve(server));
  });
}

for (const stream of [false, true]) {
  const kind = stream ? 'streamed' : 'buffered';

  test(`a ${kind} request whose worker is killed gets 503 worker_crashed, even though the socket closes first`, async () => {
    const pool = makePool({ crashNoticeGraceMs: 300 });
    await listenThenDrop(pool.workers.get(0).socketPath);
    const run = stream
      ? pool.runStreamingInference({ prompt: 'x', requestId: `kill-${kind}`, mfeId: 'chat_1' }).promise
      : pool._runRequest({ worker: pool._acquireWorker(), requestId: `kill-${kind}`, prompt: 'x', mfeId: 'chat_1', stream: false });
    const error = run.catch((err) => err);

    // The supervisor notices the death one poll after the socket has already closed.
    await sleep(60);
    pool.handleSupervisorMessage({ type: 'worker_crashed', workerId: 0 });

    const err = await error;
    assert.equal(err.code, 'worker_crashed');
    assert.equal(err.statusCode, 503);
    assert.equal(err.details.retryAfterSeconds, 2);
  });

  test(`a ${kind} request whose socket closes with no crash notice still fails as worker_closed`, async () => {
    const pool = makePool({ crashNoticeGraceMs: 30 });
    await listenThenDrop(pool.workers.get(0).socketPath);
    const run = stream
      ? pool.runStreamingInference({ prompt: 'x', requestId: `drop-${kind}`, mfeId: 'chat_1' }).promise
      : pool._runRequest({ worker: pool._acquireWorker(), requestId: `drop-${kind}`, prompt: 'x', mfeId: 'chat_1', stream: false });
    const err = await run.catch((e) => e);
    assert.equal(err.code, 'worker_closed');
    assert.equal(err.statusCode, 502);
  });
}

test('a healthy worker whose socket exists is handed out by _acquireWorker', async () => {
  const pool = makePool();
  assert.equal(pool.workers.get(0).status, 'starting');
  assert.throws(() => pool._acquireWorker(), (err) => err.code === 'no_ready_workers');

  await listenOn(pool.workers.get(0).socketPath);
  const worker = pool._acquireWorker();
  assert.equal(worker.status, 'busy', 'one request per worker, so it is busy while held');
});

test('a supervisor worker_restarted message re-arms the probe instead of trusting the claim', async () => {
  const pool = makePool({ recoveryMs: 10, recoveryAttempts: 2 });
  pool._markWorkerCrashed(0, null);
  await waitFor(() => pool.workers.get(0).recoveryAttempt >= 2);

  pool.handleSupervisorMessage({ type: 'worker_restarted', workerId: 0 });
  assert.equal(pool.workers.get(0).status, 'crashed', 'still crashed until a probe says otherwise');
  assert.equal(pool.workers.get(0).recoveryAttempt, 1, 'the attempt budget is reset');

  await listenOn(pool.workers.get(0).socketPath);
  pool.handleSupervisorMessage({ type: 'worker_restarted', workerId: 0 });
  await waitFor(() => pool.workers.get(0).status === 'ready');
});

test('a worker whose socket file is stale is quarantined after its first failed request', async () => {
  const pool = makePool({ recoveryMs: 10, recoveryAttempts: 2 });
  const socketPath = pool.workers.get(0).socketPath;
  fs.writeFileSync(socketPath, '');

  const worker = pool._acquireWorker();
  assert.equal(worker.status, 'busy', 'existsSync alone let it through');

  const error = await pool
    ._runRequest({ worker, requestId: 'stale-1', prompt: 'x', mfeId: 'doc-qa', stream: false })
    .catch((err) => err);
  assert.ok(WorkerPool.isTransportFailure(error.code), `expected a transport failure, got ${error.code}`);
  assert.equal(pool.workers.get(0).status, 'crashed');
  assert.throws(() => pool._acquireWorker(), (err) => err.code === 'no_ready_workers');
});

test('isTransportFailure separates a dead socket from a worker that answered with an error', () => {
  assert.ok(WorkerPool.isTransportFailure('worker_connect_timeout'));
  assert.ok(WorkerPool.isTransportFailure('worker_socket_error'));
  assert.ok(WorkerPool.isTransportFailure('worker_closed'));
  assert.ok(!WorkerPool.isTransportFailure('worker_error'));
  assert.ok(!WorkerPool.isTransportFailure('worker_bad_json'));
  assert.ok(!WorkerPool.isTransportFailure('no_ready_workers'));
  assert.ok(!WorkerPool.isTransportFailure(undefined));
});

test('a worker whose socket never appears stops reading as starting once the grace is up', async () => {
  const pool = makePool({ startupGraceMs: 30 });
  const worker = pool.workers.get(0);
  assert.equal(worker.status, 'starting');

  await sleep(40);
  pool._refreshWorkerReadiness();

  assert.equal(worker.status, 'crashed');
  assert.equal(worker.recoveryAttempt, 1);
});

test('a worker still inside its grace window is left alone', () => {
  const pool = makePool({ startupGraceMs: 10000 });
  pool._refreshWorkerReadiness();
  assert.equal(pool.workers.get(0).status, 'starting');
});

test('getHealth reports the failed worker without a request having been made', async () => {
  const pool = makePool({ startupGraceMs: 30 });
  assert.equal(pool.getHealth().workers[0].status, 'starting');

  await sleep(40);

  assert.equal(pool.getHealth().workers[0].status, 'crashed');
});

test('a worker that binds inside the grace window becomes ready and keeps its clock', async () => {
  const pool = makePool({ startupGraceMs: 60 });
  const worker = pool.workers.get(0);
  await listenOn(worker.socketPath);

  pool._refreshWorkerReadiness();
  assert.equal(worker.status, 'ready');

  await sleep(70);
  pool._refreshWorkerReadiness();
  assert.equal(worker.status, 'ready');
});

test('the grace clock restarts for the replacement a supervisor announces', async () => {
  const pool = makePool({ startupGraceMs: 60, recoveryMs: 10000 });
  const worker = pool.workers.get(0);
  await sleep(40);

  pool.handleSupervisorMessage({ type: 'worker_restarted', workerId: 0 });
  assert.equal(worker.status, 'crashed');

  clearTimeout(worker.recoveryTimer);
  worker.recoveryTimer = null;
  worker.status = 'starting';
  pool._refreshWorkerReadiness();

  assert.equal(worker.status, 'starting');
});

test('a pool cannot be built with a startup grace that never expires', () => {
  assert.throws(
    () =>
      new WorkerPool({
        workerCount: 1,
        workerSocketPrefix: '/tmp/edge-grace-',
        connectTimeoutMs: 50,
        startupGraceMs: 0,
      }),
    /positive startupGraceMs/
  );
});

// A fake worker that records every frame it is sent and holds the request open, the way a real
// worker does while it decodes.
async function holdingWorker(socketPath) {
  const frames = [];
  let ended = false;
  const server = await listenOn(socketPath);
  server.on('connection', (socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        frames.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
        if (frames.length === 1 && frames[0].stream) {
          socket.write(`${JSON.stringify({ type: 'token', requestId: frames[0].requestId, token: 'Hi' })}\n`);
        }
      }
    });
    socket.on('end', () => {
      ended = true;
      socket.end();
    });
  });
  return { frames, isEnded: () => ended };
}

test('cancelling a stream sends the worker a cancel frame so it stops decoding', async () => {
  const pool = makePool();
  const fake = await holdingWorker(pool.workers.get(0).socketPath);
  const tokens = [];
  const handle = pool.runStreamingInference({
    prompt: 'p', requestId: 'c-1', mfeId: 'chat_1', onToken: (t) => tokens.push(t),
  });
  await waitFor(() => tokens.length === 1);

  handle.cancel();
  await assert.rejects(handle.promise, { code: 'stream_cancelled' });
  await waitFor(() => fake.frames.length === 2 && fake.isEnded());
  assert.deepEqual(fake.frames[1], { type: 'cancel', requestId: 'c-1' });
  assert.equal(pool.workers.get(0).status, 'ready');
});

test('aborting a buffered request sends the worker a cancel frame and fails with 499', async () => {
  const pool = makePool();
  const fake = await holdingWorker(pool.workers.get(0).socketPath);
  const controller = new AbortController();
  const pending = pool.runInference({ prompt: 'p', requestId: 'c-2', mfeId: 'chat_1', signal: controller.signal });
  await waitFor(() => fake.frames.length === 1);

  controller.abort();
  await assert.rejects(pending, { code: 'request_cancelled', statusCode: 499 });
  await waitFor(() => fake.frames.length === 2 && fake.isEnded());
  assert.deepEqual(fake.frames[1], { type: 'cancel', requestId: 'c-2' });
});

test('a buffered request aborted before it starts never reaches the worker', async () => {
  const pool = makePool();
  const fake = await holdingWorker(pool.workers.get(0).socketPath);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    pool.runInference({ prompt: 'p', requestId: 'c-3', mfeId: 'chat_1', signal: controller.signal }),
    { code: 'request_cancelled' }
  );
  await sleep(50);
  assert.equal(fake.frames.length, 0);
  assert.equal(pool.workers.get(0).status, 'ready');
});
