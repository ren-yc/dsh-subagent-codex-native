'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyRpcFailure, reconcileInflightOp, listRecentTurns } = require('../relay/reconcile.cjs');

function message(clientId, text = 'repeated instruction') {
  return { id: 'item-' + String(clientId), type: 'userMessage', clientId, content: [{ type: 'text', text }] };
}

function turn(id = 'target-turn', items = [message('older-client')], status = 'completed') {
  return { id, items, status };
}

function operation(kind, extra = {}) {
  return {
    kind,
    clientId: 'current-client',
    text: 'repeated instruction',
    expectedTurnId: 'target-turn',
    expectedPrevTurnId: 'previous-turn',
    ...extra,
  };
}

function runtime({ full = [], summary, latest, local = [], loadError } = {}) {
  const calls = [];
  let fullCalls = 0;
  return {
    calls,
    controller: {
      threads: new Map([['thread', { items: local }]]),
      async ensureLoaded() { if (loadError) throw new Error(loadError); },
      async getServerLatestTurn() {
        if (latest instanceof Error) throw latest;
        return latest;
      },
    },
    client: {
      async call(method, params) {
        calls.push({ method, params });
        const value = params.itemsView === 'full'
          ? (typeof full === 'function' ? full(++fullCalls) : full)
          : summary;
        if (value instanceof Error) throw value;
        return Array.isArray(value) ? { data: value } : value;
      },
    },
  };
}

test('a confirmed turn-start response remains confirmed when cancellation follows its acknowledgement', () => {
  const error = Object.assign(new Error('cancelled after acknowledgement'), { turnStartedByThisCall: true, turnId: 'started-turn' });
  assert.equal(classifyRpcFailure(error, AbortSignal.abort(), 'start'), 'confirmed-start');
});

test('an earlier identical instruction with a different client id never confirms a new submission', async () => {
  for (const kind of ['steer', 'start']) {
    const r = runtime({ full: [turn()] });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.notEqual(result.outcome, 'confirmed', kind);
    assert.equal(result.outcome, kind === 'steer' ? 'not_submitted' : 'uncertain', kind);
  }
});

test('matching instruction text without a client id is insufficient to confirm or rule out delivery', async () => {
  for (const kind of ['steer', 'start']) {
    const r = runtime({ full: [turn('target-turn', [message(undefined)])] });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.equal(result.outcome, 'uncertain', kind);
  }
});

test('an exact observed client id confirms start and steer independently of instruction text', async () => {
  for (const kind of ['steer', 'start']) {
    const r = runtime({ full: [turn('target-turn', [message('current-client', 'different persisted formatting')])] });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.equal(result.outcome, 'confirmed', kind);
    assert.equal(result.turnId, 'target-turn');
    assert.equal(result.via, 'clientId');
  }
});

test('failure of every history query preserves uncertainty instead of declaring an empty thread', async () => {
  for (const kind of ['start', 'steer']) {
    const unavailable = new Error('synthetic history query failure');
    const r = runtime({ full: unavailable, summary: unavailable, latest: unavailable });
    const result = await reconcileInflightOp(r, 'thread', operation(kind, { expectedPrevTurnId: null }));
    assert.equal(result.outcome, 'uncertain', kind);
    assert.ok(r.calls.some((call) => call.params.itemsView === 'full'));
  }
});

test('local-only old history cannot rule out a lost start or steer submission', async () => {
  for (const kind of ['start', 'steer']) {
    const unavailable = new Error('synthetic server disconnected');
    const local = [{ turnId: kind === 'start' ? 'previous-turn' : 'target-turn', item: message('older-client') }];
    const r = runtime({ full: unavailable, summary: unavailable, latest: unavailable, local });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.equal(result.outcome, 'uncertain', kind);
  }
});

test('summary fallback omitting steer items never supplies negative delivery evidence', async () => {
  for (const kind of ['start', 'steer']) {
    const fallback = kind === 'start' ? turn('previous-turn') : turn();
    const r = runtime({ full: new Error('itemsView unsupported'), summary: [fallback], latest: fallback });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.equal(result.outcome, 'uncertain', kind);
    assert.ok(r.calls.some((call) => call.params.itemsView === undefined));
  }
});

test('a nominal full response with missing items is incomplete evidence', async () => {
  for (const kind of ['start', 'steer']) {
    const id = kind === 'start' ? 'previous-turn' : 'target-turn';
    const r = runtime({ full: [{ id, status: 'completed' }] });
    const result = await reconcileInflightOp(r, 'thread', operation(kind));
    assert.equal(result.outcome, 'uncertain', kind);
  }
});

test('explicitly downgraded full responses never prove a start or steer was not delivered', async () => {
  for (const kind of ['start', 'steer']) {
    for (const location of ['response', 'turn']) {
      for (const itemsView of ['summary', 'notLoaded']) {
        const target = turn(kind === 'start' ? 'previous-turn' : 'target-turn');
        const response = { data: [target] };
        if (location === 'response') response.itemsView = itemsView;
        else target.itemsView = itemsView;
        const result = await reconcileInflightOp(runtime({ full: response }), 'thread', operation(kind));
        assert.equal(result.outcome, 'uncertain', [kind, location, itemsView].join(' '));
      }
    }
  }
});

test('an exact client id in an explicitly downgraded response still proves delivery', async () => {
  for (const location of ['response', 'turn']) {
    for (const itemsView of ['summary', 'notLoaded']) {
      const target = turn('target-turn', [message('current-client')]);
      const response = { data: [target] };
      if (location === 'response') response.itemsView = itemsView;
      else target.itemsView = itemsView;
      const result = await reconcileInflightOp(runtime({ full: response }), 'thread', operation('steer'));
      assert.equal(result.outcome, 'confirmed', [location, itemsView].join(' '));
    }
  }
});

test('a steer target outside the finite full-history window is not proven undelivered', async () => {
  const r = runtime({ full: { data: [turn('newer-turn')], nextCursor: 'older-page' } });
  const result = await reconcileInflightOp(r, 'thread', operation('steer'));
  assert.equal(result.outcome, 'uncertain');
});

test('local target history cannot fill a missing authoritative target for a negative decision', async () => {
  const local = [{ turnId: 'target-turn', item: message('older-client') }];
  const r = runtime({ full: [turn('newer-turn')], local });
  const result = await reconcileInflightOp(r, 'thread', operation('steer'));
  assert.equal(result.outcome, 'uncertain');
});

test('full terminal target history with complete client ids can prove a steer absent', async () => {
  const r = runtime({ full: [turn()] });
  const result = await reconcileInflightOp(r, 'thread', operation('steer'));
  assert.equal(result.outcome, 'not_submitted');
  assert.match(result.reason, /full history lacks our clientId/);
});

test('authoritative empty history only proves absence when no prior turn was known', async () => {
  const fresh = await reconcileInflightOp(runtime(), 'thread', operation('start', { expectedPrevTurnId: null }));
  assert.equal(fresh.outcome, 'not_submitted');
  const inconsistent = await reconcileInflightOp(runtime(), 'thread', operation('start'));
  assert.equal(inconsistent.outcome, 'uncertain');
});

test('the authoritative latest pre-submit terminal turn proves no follow-up turn started', async () => {
  const result = await reconcileInflightOp(runtime({ full: [turn('previous-turn')] }), 'thread', operation('start'));
  assert.equal(result.outcome, 'not_submitted');
  const running = await reconcileInflightOp(runtime({ full: [turn('previous-turn', [message('older-client')], 'inProgress')] }), 'thread', operation('start'));
  assert.equal(running.outcome, 'uncertain');
});

test('a live start transport keeps empty and previous terminal histories uncertain', async () => {
  const histories = [[], ...['completed', 'interrupted', 'failed'].map((status) => [turn('previous-turn', [], status)])];
  for (const full of histories) {
    const op = operation('start', { expectedPrevTurnId: full.length ? 'previous-turn' : null });
    const pending = await reconcileInflightOp(runtime({ full }), 'thread', op, { mayStillReceive: true });
    assert.equal(pending.outcome, 'uncertain');
    assert.match(pending.reason, /may still accept.*turn\/start/);
    const retired = await reconcileInflightOp(runtime({ full }), 'thread', op, { mayStillReceive: false });
    assert.equal(retired.outcome, 'not_submitted');
  }
});

test('an observed client id confirms a start even while its transport may still receive', async () => {
  for (const source of ['full', 'summary', 'local']) {
    const matching = turn('accepted-turn', [message('current-client')]);
    const r = runtime({
      full: source === 'full' ? [matching] : new Error('full history unavailable'),
      summary: source === 'summary' ? [matching] : new Error('summary history unavailable'),
      local: source === 'local' ? [{ turnId: matching.id, item: matching.items[0] }] : [],
    });
    const result = await reconcileInflightOp(r, 'thread', operation('start'), { mayStillReceive: true });
    assert.equal(result.outcome, 'confirmed', source);
    assert.equal(result.turnId, matching.id);
  }
});

test('the start transport guard leaves terminal steer evidence unchanged', async () => {
  const result = await reconcileInflightOp(runtime({ full: [turn()] }), 'thread', operation('steer'), { mayStillReceive: true });
  assert.equal(result.outcome, 'not_submitted');
});

test('an exact client id in local or summary history still provides positive delivery evidence', async () => {
  for (const source of ['local', 'summary']) {
    const r = runtime({
      full: new Error('full history unavailable'),
      summary: source === 'summary' ? [turn('target-turn', [message('current-client')])] : new Error('summary unavailable'),
      local: source === 'local' ? [{ turnId: 'target-turn', item: message('current-client') }] : [],
    });
    const result = await reconcileInflightOp(r, 'thread', operation('steer'));
    assert.equal(result.outcome, 'confirmed', source);
  }
});

test('a later successful full query can prove an initially running steer target ended without delivery', async () => {
  const r = runtime({ full: (attempt) => [turn('target-turn', [message('older-client')], attempt === 1 ? 'inProgress' : 'completed')] });
  const result = await reconcileInflightOp(r, 'thread', operation('steer'));
  assert.equal(result.outcome, 'not_submitted');
  assert.equal(r.calls.filter((call) => call.params.itemsView === 'full').length, 2);
});

test('a failed thread resume remains uncertain without attempting history-based negative proof', async () => {
  const r = runtime({ loadError: 'synthetic resume failure' });
  const result = await reconcileInflightOp(r, 'thread', operation('start'));
  assert.equal(result.outcome, 'uncertain');
  assert.equal(r.calls.length, 0);
});

test('the broker history wrapper retains an array result without granting fallback authority', async () => {
  const r = runtime({ full: new Error('full history unavailable'), summary: [turn('previous-turn')] });
  const turns = await listRecentTurns(r, 'thread', 1);
  assert.equal(Array.isArray(turns), true);
  assert.equal(turns[0].id, 'previous-turn');
});
