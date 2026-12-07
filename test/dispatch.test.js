import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { Store } from '../src/store.js';
import { Runner } from '../src/runner.js';
import { validateMonitor } from '../src/validation.js';

const config = validateMonitor({ name: 'Catalog', url: 'https://example.com/health', intervalSeconds: 10 });
const healthy = {
  checkedAt: new Date(1000).toISOString(), ok: true, statusCode: 200,
  durationMs: 1, failureCode: null, message: null
};

function setup(t, count) {
  const store = new Store();
  const monitors = Array.from({ length: count }, (_, index) => store.create(config, index));
  const pending = new Map(monitors.map(({ id }) => [id, Promise.withResolvers()]));
  const started = [];
  const errors = [];
  const runner = new Runner(store, monitor => {
    started.push(monitor.id);
    return pending.get(monitor.id).promise;
  }, { concurrency: 2, now: () => 1000, onError: error => errors.push(error) });
  t.after(async () => {
    for (const task of pending.values()) task.resolve(healthy);
    await runner.stop();
    store.close();
  });
  return { store, monitors, pending, started, errors, runner };
}

test('manual checks share scheduler capacity without blocking unrelated due monitors', { timeout: 5000 }, async t => {
  const { store, monitors, pending, started, errors, runner } = setup(t, 3);
  const [manual, scheduled, waiting] = monitors;
  const running = runner.run(manual.id);
  const firstTick = runner.tick();
  assert.deepEqual(started, [manual.id, scheduled.id]);
  await runner.tick();
  await assert.rejects(runner.run(manual.id), { status: 409 });
  await assert.rejects(runner.run(waiting.id), { status: 429 });
  assert.deepEqual(started, [manual.id, scheduled.id]);

  pending.get(scheduled.id).resolve(healthy);
  await firstTick;
  assert.deepEqual([...runner.active.keys()], [manual.id]);
  const nextTick = runner.tick();
  assert.deepEqual(started, monitors.map(({ id }) => id));
  pending.get(waiting.id).resolve(healthy);
  await nextTick;
  assert.deepEqual([...runner.active.keys()], [manual.id]);
  pending.get(manual.id).resolve(healthy);
  const result = await running;
  assert.equal(result.monitorId, manual.id);
  assert.equal(result.ok, true);

  await runner.tick();
  assert.deepEqual(started, monitors.map(({ id }) => id));
  assert.deepEqual(errors, []);
  assert.equal(runner.active.size, 0);
  for (const monitor of monitors) {
    assert.equal(store.get(monitor.id).status, 'up');
    assert.equal(store.checks(monitor.id, 100).length, 1);
  }
});

test('overlapping ticks reuse a released slot while an earlier batch is still running', { timeout: 5000 }, async t => {
  const { store, monitors, pending, started, errors, runner } = setup(t, 3);
  const [slow, fast, waiting] = monitors;
  const firstTick = runner.tick();
  assert.deepEqual(started, [slow.id, fast.id]);
  pending.get(fast.id).resolve(healthy);
  await settle();
  assert.deepEqual([...runner.active.keys()], [slow.id]);

  const overlappingTick = runner.tick();
  assert.deepEqual(started, monitors.map(({ id }) => id));
  assert.deepEqual([...runner.active.keys()], [slow.id, waiting.id]);
  await runner.tick();
  assert.deepEqual(started, monitors.map(({ id }) => id));
  pending.get(waiting.id).resolve(healthy);
  await overlappingTick;
  assert.deepEqual([...runner.active.keys()], [slow.id]);
  assert.deepEqual(store.checks(slow.id, 100), []);

  pending.get(slow.id).resolve(healthy);
  await firstTick;
  await runner.tick();
  assert.deepEqual(started, monitors.map(({ id }) => id));
  assert.deepEqual(errors, []);
  assert.equal(runner.active.size, 0);
  for (const monitor of monitors) assert.equal(store.checks(monitor.id, 100).length, 1);
});

test('the next scheduled check waits a full interval from completion', async t => {
  const unhealthy = { ...healthy, ok: false, statusCode: 503, failureCode: 'status_mismatch', message: 'Unavailable' };
  const failure = new Error('Transport failed');
  for (const [name, outcome] of [['healthy', healthy], ['unhealthy', unhealthy], ['exception', failure]]) {
    await t.test(name, async t => {
      const store = new Store();
      const monitor = store.create(config, 1000);
      const pending = Promise.withResolvers();
      const errors = [];
      let now = 1000;
      let calls = 0;
      const runner = new Runner(store, () => {
        if (++calls === 1) return pending.promise;
        return { ...healthy, checkedAt: new Date(now).toISOString() };
      }, { now: () => now, onError: error => errors.push(error) });
      t.after(async () => {
        pending.resolve(healthy);
        await runner.stop();
        store.close();
      });

      const ticking = runner.tick();
      now = 25000;
      if (outcome === failure) pending.reject(failure);
      else pending.resolve(outcome);
      await ticking;
      assert.equal(calls, 1);
      assert.equal(runner.active.size, 0);
      assert.deepEqual(errors, outcome === failure ? [failure] : []);
      const current = store.get(monitor.id);
      assert.equal(current.nextCheckAt, new Date(35000).toISOString());
      assert.equal(current.status, outcome === healthy ? 'up' : 'pending');
      assert.equal(current.consecutiveFailures, outcome === unhealthy ? 1 : 0);
      assert.equal(current.lastCheckedAt, outcome === failure ? null : healthy.checkedAt);
      assert.equal(store.checks(monitor.id, 100).length, outcome === failure ? 0 : 1);
      assert.deepEqual(store.incidents(monitor.id, 100), []);

      now = 34999;
      await runner.tick();
      assert.equal(calls, 1);
      now = 35000;
      await runner.tick();
      assert.equal(calls, 2);
      assert.equal(runner.active.size, 0);
      assert.deepEqual(errors, outcome === failure ? [failure] : []);
      assert.equal(store.get(monitor.id).nextCheckAt, new Date(45000).toISOString());
      assert.equal(store.get(monitor.id).status, 'up');
      assert.equal(store.get(monitor.id).consecutiveFailures, 0);
      const checks = store.checks(monitor.id, 100);
      assert.equal(checks.length, outcome === failure ? 1 : 2);
      assert.equal(checks[0].checkedAt, new Date(now).toISOString());
      assert.equal(checks[0].ok, true);
      if (outcome !== failure) assert.equal(checks[1].ok, outcome.ok);
    });
  }
});

test('shutdown drains scheduled checks without reporting late failures or saving late results', { timeout: 5000 }, async t => {
  const { store, monitors, pending, started, errors, runner } = setup(t, 3);
  const [failing, succeeding, waiting] = monitors;
  const ticking = runner.tick();
  const stopping = runner.stop();
  assert.equal(runner.controller.signal.aborted, true);
  await runner.tick();
  assert.deepEqual(started, [failing.id, succeeding.id]);
  pending.get(failing.id).reject(new Error('Transport closed during shutdown'));
  pending.get(succeeding.id).resolve(healthy);
  await Promise.all([ticking, stopping]);

  assert.deepEqual(errors, []);
  assert.equal(runner.active.size, 0);
  assert.deepEqual(store.get(waiting.id), waiting);
  for (const monitor of monitors) {
    const current = store.get(monitor.id);
    assert.equal(current.status, 'pending');
    assert.equal(current.consecutiveFailures, 0);
    assert.equal(current.lastCheckedAt, null);
    assert.deepEqual(store.checks(monitor.id, 100), []);
    assert.deepEqual(store.incidents(monitor.id, 100), []);
  }
});
