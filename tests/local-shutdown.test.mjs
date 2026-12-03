import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LocalShutdown } from '../local/shutdown.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(overrides = {}) {
  const events = [], exited = deferred();
  const server = new EventEmitter();
  server.close = callback => { events.push('close'); queueMicrotask(() => callback()); };
  server.closeAllConnections = () => { events.push('close-connections'); };
  const lifecycle = new LocalShutdown({ server,
    connection: { beginShutdown() { events.push('freeze'); }, drain: async () => {} },
    flushJournal: async () => { events.push('flush'); },
    disconnect: async () => { events.push('disconnect'); },
    closeInput: () => { events.push('close-input'); },
    log: () => {}, warn: message => { events.push({ warning: message }); },
    exit: code => { events.push({ exit: code }); exited.resolve(code); },
    ...overrides,
  });
  const socket = new EventEmitter();
  socket.destroy = () => { events.push('destroy-socket'); };
  server.emit('connection', socket);
  return { lifecycle, events, exited: exited.promise };
}

test('shutdown drains work and final disk writes before clearing credentials and closing the listener', async () => {
  const work = deferred(), disk = deferred(), writing = deferred();
  const f = fixture({
    connection: { beginShutdown() { f.events.push('freeze'); }, drain: () => work.promise },
    async flushJournal() { f.events.push('flush'); writing.resolve(); await disk.promise; },
  });
  const response = new EventEmitter();
  const completion = f.lifecycle.start({ response });
  assert.strictEqual(f.lifecycle.start(), completion, 'repeated signal must not force an earlier stop');
  assert.deepEqual(f.events, ['freeze']);
  work.resolve(); await writing.promise;
  assert.deepEqual(f.events, ['freeze', 'flush']);
  disk.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['freeze', 'flush', 'disconnect']);
  response.emit('finish');
  await completion;
  assert.equal(await f.exited, 0);
  assert.deepEqual(f.events, ['freeze', 'flush', 'disconnect', 'close-input', 'close', 'close-connections', 'destroy-socket', { exit: 0 }]);
});

test('shutdown flush failure exits with an error and closes held sockets without claiming a save', async () => {
  const f = fixture({ flushJournal: async () => { throw new Error('Fixture disk failure'); } });
  await f.lifecycle.start();
  assert.equal(await f.exited, 1);
  assert.ok(f.events.some(event => event.warning?.includes('could not finish saving')));
  assert.ok(f.events.includes('destroy-socket'));
  assert.ok(f.events.includes('disconnect'));
});

test('the shutdown deadline closes localhost even if active work never settles', async () => {
  const f = fixture({ timeoutMs: 30, connection: { beginShutdown() {}, drain: () => new Promise(() => {}) } });
  f.lifecycle.start();
  assert.equal(await f.exited, 1);
  assert.equal(f.events.includes('flush'), false, 'do not begin an unsafe late write at the deadline');
  assert.ok(f.events.includes('disconnect'));
  assert.ok(f.events.includes('close'));
  assert.ok(f.events.includes('destroy-socket'));
});
