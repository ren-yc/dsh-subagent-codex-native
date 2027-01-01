'use strict';

const { createHash } = require('node:crypto');

/**
 * Classify an RPC failure from turn/start or turn/steer.
 * Only a definitive server rejection (JSON-RPC error response received) is a
 * proven non-delivery. Timeout, socket close, process exit, or abort after the
 * request may have been written are ambiguous.
 */
function classifyRpcFailure(err, signal, kind) {
  // Numeric JSON-RPC error codes (-32600, -32601, -32602, -32000...) come from an
  // explicit server error response, which never enqueues the turn or steer.
  if (typeof err?.code === 'number') return 'rejected';
  if (kind === 'steer' && err?.steerRpcSent !== true) return 'rejected';
  if (kind === 'start' && err?.turnRpcSent !== true) return 'rejected';
  if (err?.turnStartedByThisCall) return 'confirmed-start';
  if (signal?.aborted || err?.name === 'AbortError') return 'ambiguous';
  const msg = String(err?.message || err || '');
  if (/timed out|exited|stdin closed|ECONNRESET|EPIPE|socket|aborted|cancelled/i.test(msg)) return 'ambiguous';
  return 'ambiguous';
}

function isConflictOrNoActiveError(err) {
  const msg = String(err?.message || err || '');
  return /expectedTurnId|expected active turn|no active turn|already has an active turn|expected .* but found|not steerable/i.test(msg);
}

function batchIdOf(ids, kind) {
  const h = createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 24);
  return `cnr-${kind}-${h}`;
}

function itemText(item) {
  if (!item || item.type !== 'userMessage' || !Array.isArray(item.content)) return '';
  return item.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

function turnUserItems(turn) {
  if (!turn || !Array.isArray(turn.items)) return [];
  return turn.items.filter((it) => it && it.type === 'userMessage');
}

/** Find a turn item carrying our clientId across the given turns. */
function findByClientId(turns, clientId) {
  if (!clientId) return null;
  for (const turn of turns) {
    for (const item of turnUserItems(turn)) {
      if (item.clientId === clientId) return { turn, item };
    }
  }
  return null;
}

function findByText(turns, text, turnId) {
  const want = String(text || '').trim();
  if (!want) return null;
  for (const turn of turns) {
    if (turnId && turn.id !== turnId) continue;
    for (const item of turnUserItems(turn)) {
      if (itemText(item) === want) return { turn, item };
    }
  }
  return null;
}

/**
 * Query recent turns from app-server (requiring itemsView=full so steered items
 * are included). Tries direct client.call with itemsView=full and falls back to
 * controller.getServerLatestTurn / thread/turns/list without itemsView for
 * fixtures that do not understand the parameter.
 */
async function listRecentTurns(runtime, threadId, limit = 20) {
  const { controller, client } = runtime;
  const call = (params) => client.call('thread/turns/list', params, 6000, null);
  const mergeWithLocal = (turns) => mergeLocalControllerItems(controller, threadId, turns);
  try {
    const r = await call({ threadId, limit, sortDirection: 'desc', itemsView: 'full' });
    if (Array.isArray(r?.data)) return mergeWithLocal(r.data);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/not materialized yet|no rollout found/i.test(msg)) {
      // Even before rollout materializes, local events may have observed items.
      const local = mergeWithLocal([]);
      return local;
    }
  }
  try {
    const r = await call({ threadId, limit, sortDirection: 'desc' });
    if (Array.isArray(r?.data) && r.data.length) return mergeWithLocal(r.data);
  } catch {}
  try {
    const latest = await controller.getServerLatestTurn(threadId, 5000);
    if (latest) return mergeWithLocal([latest]);
  } catch {}
  return mergeWithLocal([]);
}

function mergeLocalControllerItems(controller, threadId, turns) {
  const s = controller.threads?.get?.(threadId);
  if (!s || !Array.isArray(s.items) || !s.items.length) return turns;
  const localTurnIds = new Set(s.items.map((e) => e.turnId).filter(Boolean));
  const out = [...turns];
  for (const tid of localTurnIds) {
    const localItems = s.items.filter((e) => e.turnId === tid).map((e) => e.item).filter((it) => it && it.type === 'userMessage');
    if (!localItems.length) continue;
    const idx = out.findIndex((t) => t.id === tid);
    if (idx >= 0) {
      out[idx] = { ...out[idx], items: mergeItems(out[idx].items || [], localItems) };
    } else {
      const st = s.lastTurnStatuses?.[tid] || (s.turnId === tid ? s.status : 'completed') || 'completed';
      out.unshift({ id: tid, status: st, items: localItems });
    }
  }
  return out;
}

function mergeItems(base, extra) {
  const out = Array.isArray(base) ? [...base] : [];
  for (const item of extra) {
    if (!item || item.type !== 'userMessage') continue;
    const idx = out.findIndex((o) => o && o.type === 'userMessage' && o.id === item.id);
    if (idx >= 0) out[idx] = item; else out.push(item);
  }
  return out;
}

/**
 * Reconcile a persisted in-flight operation against server history.
 * Returns one of:
 *  - { outcome: 'confirmed', turnId, via }
 *  - { outcome: 'not_submitted', reason }  (safe to submit with the same clientId)
 *  - { outcome: 'uncertain', reason }      (cannot tell; caller must not resend)
 *
 * Before looking, we always try to resume/load the thread so a brand-new
 * app-server process serves authoritative history and live turn state.
 */
async function reconcileInflightOp(runtime, threadId, op, { cwd, signal } = {}) {
  const { controller } = runtime;
  const explicitExpectedTurnId = op.expectedTurnId;
  try {
    await controller.ensureLoaded(threadId, { cwd, sandbox: undefined }, signal);
  } catch (err) {
    return { outcome: 'uncertain', reason: `thread/resume failed during reconciliation: ${String(err?.message || err)}` };
  }

  let turns = await listRecentTurns(runtime, threadId, 20);
  const byClient = findByClientId(turns, op.clientId);
  if (byClient) return { outcome: 'confirmed', turnId: byClient.turn.id, via: 'clientId' };

  // Fallback for servers that omit clientId on items: match exact batch text on
  // a turn that is still active (for steer) or the newest turn newer than our
  // pre-submit turnId (for start).
  if (op.kind === 'steer') {
    if (explicitExpectedTurnId) {
      const inExpected = findByText(turns, op.text, explicitExpectedTurnId);
      if (inExpected) {
        // If the expected turn is STILL inProgress, only text match would be
        // ambiguous with an earlier identical steer; re-check clientId or defer.
        const targetTurn = turns.find((t) => t.id === explicitExpectedTurnId);
        if (targetTurn?.status !== 'inProgress') return { outcome: 'confirmed', turnId: targetTurn?.id || explicitExpectedTurnId, via: 'text-terminal-turn' };
        return { outcome: 'uncertain', reason: 'steer not visible yet while target turn still runs' };
      }
    }
    // Check server latest turn state to know whether target turn ended (steer could not have landed on a new turn).
    let latest = turns[0];
    if (!latest) {
      try {
        latest = await controller.getServerLatestTurn(threadId, 4000);
        if (latest && (!turns.length || turns[0].id !== latest.id)) turns = [latest, ...turns];
      } catch {}
    }
    const latestStatus = latest?.status;
    if (explicitExpectedTurnId && latest && latest.id !== explicitExpectedTurnId) {
      // Target turn already ended and no newer turn contains our clientId/text:
      // our steer did not start a new turn (steer never starts turns). It was NOT delivered.
      return { outcome: 'not_submitted', reason: `target turn ${explicitExpectedTurnId} ended without our steer (latest ${latest.id} ${latestStatus})` };
    }
    if (explicitExpectedTurnId && latest && latest.id === explicitExpectedTurnId && latestStatus && latestStatus !== 'inProgress') {
      // Expected turn already terminal and no matching item in its full history:
      // steer cannot succeed after turn completion.
      return { outcome: 'not_submitted', reason: `target turn ${explicitExpectedTurnId} is ${latestStatus} and does not contain our message` };
    }
    // Target turn still running (or unknown latest) and clientId not found after
    // initial check: poll briefly in case item persistence lagged the RPC response.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const again = await listRecentTurns(runtime, threadId, 20);
      const hit = findByClientId(again, op.clientId);
      if (hit) return { outcome: 'confirmed', turnId: hit.turn.id, via: 'clientId-retry' };
      if (explicitExpectedTurnId) {
        const t = again.find((x) => x.id === explicitExpectedTurnId);
        if (t && t.status !== 'inProgress') {
          return { outcome: 'not_submitted', reason: `target turn became ${t.status} without our message` };
        }
      }
      turns = again;
    }
    return { outcome: 'uncertain', reason: 'steer outcome still unknown after bounded polling' };
  }

  // kind === 'start'
  // A brand-new thread that never materialized a rollout cannot have accepted our
  // turn/start (turn/start writes the rollout before returning).
  if (!turns.length) {
    // Verify via server latest turn helper (covers mocks without thread/turns/list).
    try {
      const latest = await controller.getServerLatestTurn(threadId, 4000);
      if (!latest) return { outcome: 'not_submitted', reason: 'no turns exist on thread after uncertain start' };
      turns = [latest];
    } catch {
      return { outcome: 'not_submitted', reason: 'thread has no turns after uncertain start' };
    }
  }
  const expectedPrev = op.expectedPrevTurnId || null;
  const matchingNewer = expectedPrev
    ? turns.filter((t) => t.id !== expectedPrev)
    : turns;
  for (const t of matchingNewer) {
    const hit = findByClientId([t], op.clientId);
    if (hit) return { outcome: 'confirmed', turnId: hit.turn.id, via: 'clientId' };
  }
  // Text fallback on the newest turn if it differs from pre-start turn id:
  const newest = matchingNewer[0];
  if (newest) {
    const byTxt = findByText([newest], op.text);
    if (byTxt) return { outcome: 'confirmed', turnId: newest.id, via: 'text-latest-turn' };
    if (expectedPrev && newest.id === expectedPrev && newest.status !== 'inProgress') {
      return { outcome: 'not_submitted', reason: `latest turn is still pre-start turn ${expectedPrev} (${newest.status})` };
    }
    if (expectedPrev && newest.id === expectedPrev && newest.status === 'inProgress') {
      // Pre-start turn is still running and lacks our clientId/text. Either our
      // start never ran (server busy would have rejected with JSON-RPC error) or
      // it is about to start behind the active turn. Do NOT blindly resend.
      return { outcome: 'uncertain', reason: 'pre-start turn still active and new turn not yet observed' };
    }
  }
  return { outcome: 'uncertain', reason: 'could not confirm or rule out turn/start delivery' };
}

module.exports = {
  classifyRpcFailure,
  isConflictOrNoActiveError,
  batchIdOf,
  findByClientId,
  findByText,
  listRecentTurns,
  reconcileInflightOp,
};
