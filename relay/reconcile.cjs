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
  if (kind === 'start' && err?.turnStartedByThisCall) return 'confirmed-start';
  if (kind === 'steer' && err?.steerRpcSent !== true) return 'rejected';
  if (kind === 'start' && err?.turnRpcSent !== true) return 'rejected';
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

/**
 * Preserve the evidence source when querying recent turns. Only a successful
 * itemsView=full response supplies negative history evidence; a start also needs
 * late acceptance ruled out. Summary and local histories can confirm an exact
 * observed clientId but cannot justify a compensating send.
 */
async function queryRecentTurns(runtime, threadId, limit = 20) {
  const { controller, client } = runtime;
  const call = (params) => client.call('thread/turns/list', params, 6000, null);
  const mergeWithLocal = (turns) => mergeLocalControllerItems(controller, threadId, turns);
  try {
    const r = await call({ threadId, limit, sortDirection: 'desc', itemsView: 'full' });
    if (Array.isArray(r?.data)) {
      const authoritative = (r.itemsView === undefined || r.itemsView === 'full')
        && r.data.every((turn) => turn && typeof turn.id === 'string' && Array.isArray(turn.items)
          && (turn.itemsView === undefined || turn.itemsView === 'full'));
      return { turns: mergeWithLocal(r.data), authoritative, serverTurns: authoritative ? r.data : [] };
    }
  } catch {}
  try {
    const r = await call({ threadId, limit, sortDirection: 'desc' });
    if (Array.isArray(r?.data)) return { turns: mergeWithLocal(r.data), authoritative: false, serverTurns: [] };
  } catch {}
  try {
    const latest = await controller.getServerLatestTurn(threadId, 5000);
    if (latest) return { turns: mergeWithLocal([latest]), authoritative: false, serverTurns: [] };
  } catch {}
  return { turns: mergeWithLocal([]), authoritative: false, serverTurns: [] };
}

async function listRecentTurns(runtime, threadId, limit = 20) {
  return (await queryRecentTurns(runtime, threadId, limit)).turns;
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
 * Before looking, we try to resume/load the thread. An already-loaded thread
 * may skip that RPC; history cannot rule out a start its live process may accept.
 */
async function reconcileInflightOp(runtime, threadId, op, { cwd, signal, mayStillReceive = false } = {}) {
  const { controller } = runtime;
  const explicitExpectedTurnId = op.expectedTurnId;
  try {
    const options = runtime.relayResumeOptions?.(signal) || { cwd, sandbox: undefined };
    await controller.ensureLoaded(threadId, options, signal);
  } catch (err) {
    return { outcome: 'uncertain', reason: `thread/resume failed during reconciliation: ${String(err?.message || err)}` };
  }

  let evidence = await queryRecentTurns(runtime, threadId, 20);
  const byClient = findByClientId(evidence.turns, op.clientId);
  if (byClient) return { outcome: 'confirmed', turnId: byClient.turn.id, via: 'clientId' };

  const terminal = (turn) => ['completed', 'interrupted', 'failed'].includes(turn?.status);
  const undeliveredSteer = (history) => {
    if (!history.authoritative || !explicitExpectedTurnId || !op.clientId) return null;
    const target = history.serverTurns.find((turn) => turn.id === explicitExpectedTurnId);
    if (!terminal(target)) return null;
    // Missing client ids may reflect an older/incomplete server view. Exact
    // text cannot distinguish this submission from an earlier identical one.
    if (turnUserItems(target).some((item) => typeof item.clientId !== 'string' || !item.clientId)) return null;
    return { outcome: 'not_submitted', reason: `target turn ${target.id} is ${target.status} and its full history lacks our clientId` };
  };

  if (op.kind === 'steer') {
    const absent = undeliveredSteer(evidence);
    if (absent) return absent;
    // Target turn still running (or unknown latest) and clientId not found after
    // initial check: poll briefly in case item persistence lagged the RPC response.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((r) => setTimeout(r, 150));
      evidence = await queryRecentTurns(runtime, threadId, 20);
      const hit = findByClientId(evidence.turns, op.clientId);
      if (hit) return { outcome: 'confirmed', turnId: hit.turn.id, via: 'clientId-retry' };
      const absentAfterRetry = undeliveredSteer(evidence);
      if (absentAfterRetry) return absentAfterRetry;
    }
    return { outcome: 'uncertain', reason: 'steer outcome still unknown after bounded polling' };
  }

  if (mayStillReceive) {
    return { outcome: 'uncertain', reason: 'the app-server process may still accept the pending turn/start; history alone cannot rule out delivery' };
  }
  if (!evidence.authoritative || !op.clientId) {
    return { outcome: 'uncertain', reason: 'no authoritative full history is available to rule out turn/start delivery' };
  }
  const expectedPrev = op.expectedPrevTurnId || null;
  const newest = evidence.serverTurns[0];
  if (!newest && !expectedPrev) {
    return { outcome: 'not_submitted', reason: 'authoritative full history confirms no turns exist on the new thread' };
  }
  if (expectedPrev && newest?.id === expectedPrev && terminal(newest)) {
    return { outcome: 'not_submitted', reason: `latest turn is still pre-start turn ${expectedPrev} (${newest.status})` };
  }
  return { outcome: 'uncertain', reason: 'could not confirm or rule out turn/start delivery' };
}

module.exports = {
  classifyRpcFailure,
  isConflictOrNoActiveError,
  batchIdOf,
  findByClientId,
  listRecentTurns,
  reconcileInflightOp,
};
