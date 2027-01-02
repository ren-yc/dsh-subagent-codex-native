'use strict';
// A stdio-only process fixture. It never executes commands or contacts a model.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
assert.ok(process.argv.includes('app-server') && process.argv.includes('--stdio'));
assert.equal(process.env.OPENAI_API_KEY, 'TEST_ONLY_NOT_A_REAL_KEY');
assert.equal(process.env.OPENAI_BASE_URL, 'http://127.0.0.1:9/v1');
assert.ok(process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME));
assert.ok(!process.env.CODEX_BRIDGE_TEST_SENTINEL);
assert.ok(!Object.keys(process.env).some(k => k.startsWith('DSH_')));
const home = process.env.CODEX_HOME;
const statePath = path.join(home, 'state.json');
const logPath = path.join(home, 'rpc.jsonl');
const controlPath = path.join(home, 'control.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { nextThread: 1, nextTurn: 1, threads: {} };
const pending = new Map();
let nextRequest = 1;
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ id, result });
const event = (method, params) => send({ method, params });
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
function log(msg) {
  if (msg.result?.answers) {
    const answers = Object.fromEntries(Object.keys(msg.result.answers).map(k => [k, { answers: ['<redacted>'] }]));
    msg = { ...msg, result: { answers } };
  }
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...msg }) + '\n');
}
function request(method, params) {
  const id = 'server:' + nextRequest++;
  send({ id, method, params });
  return new Promise(resolve => pending.set(id, resolve));
}
function emitItem(thread, turn, item, phase = 'completed') {
  const index = turn.items.findIndex(i => i.id === item.id);
  if (index >= 0) turn.items[index] = item; else turn.items.push(item);
  event('item/' + phase, { threadId: thread.id, turnId: turn.id, item });
  save();
}
function complete(thread, turn, text = 'mock completed', status = 'completed') {
  if (turn.status !== 'inProgress') return;
  if (text) emitItem(thread, turn, { id: turn.id + '-message', type: 'agentMessage', text });
  turn.status = status;
  save();
  event('turn/completed', { threadId: thread.id, turn });
}
async function perform(thread, turn, task) {
  if (task.mode === 'hold') return;
  if (task.mode === 'crash') { setTimeout(() => process.exit(19), 20); return; }
  if (task.mode === 'failed') {
    request('item/tool/requestUserInput', { threadId: thread.id, turnId: turn.id, itemId: 'failed-question', isBlocking: true, questions: [{ id: 'confirm', header: 'Fixture', question: 'Synthetic pending question', isOther: true }] });
    turn.error = { message: 'synthetic turn failure' };
    complete(thread, turn, 'partial result before failure', 'failed');
    return;
  }
  if (task.mode === 'question') {
    const result = await request('item/tool/requestUserInput', { threadId: thread.id, turnId: turn.id, itemId: 'question-item', isBlocking: true, questions: task.questions });
    complete(thread, turn, result.answers ? 'answers accepted: ' + Object.keys(result.answers).join(',') : 'question rejected');
    return;
  }
  if (task.mode === 'approval') {
    if (task.items) for (const it of task.items) emitItem(thread, turn, it, 'started');
    const result = await request(task.method || 'item/commandExecution/requestApproval', { threadId: thread.id, turnId: turn.id, cwd: thread.cwd, command: 'npm test', ...task.params });
    complete(thread, turn, 'approval response: ' + JSON.stringify(result));
    return;
  }
  if (task.mode === 'output') {
    const cmd = { id: 'cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress', aggregatedOutput: '' };
    emitItem(thread, turn, cmd, 'started');
    const done = { ...cmd, status: 'completed', exitCode: 0, aggregatedOutput: 'begin\n' + 'x'.repeat(2400) + '\nend' };
    emitItem(thread, turn, done);
    emitItem(thread, turn, done);
    emitItem(thread, turn, cmd, 'started');
    const file = { id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: path.join(thread.cwd, 'hello.txt'), kind: { type: 'update' }, diff: '+new\n' }] };
    emitItem(thread, turn, file, 'started');
    emitItem(thread, turn, file);
    emitItem(thread, turn, file);
    complete(thread, turn, 'output complete');
    return;
  }
  complete(thread, turn);
}
async function handle(msg) {
  log(msg);
  if (msg.method === undefined) {
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg.result || { error: msg.error }); }
    return;
  }
  const p = msg.params || {};
  const control = fs.existsSync(controlPath) ? JSON.parse(fs.readFileSync(controlPath, 'utf8')) : {};
  switch (msg.method) {
    case 'initialize': reply(msg.id, { userAgent: 'isolated-mock' }); break;
    case 'initialized': break;
    case 'thread/start': {
      const thread = { id: 'thread-' + state.nextThread++, cwd: p.cwd, turns: [] };
      state.threads[thread.id] = thread; save();
      reply(msg.id, { thread: { id: thread.id }, cwd: thread.cwd, model: p.model || 'mock-model' }); break;
    }
    case 'thread/resume': {
      const thread = state.threads[p.threadId];
      if (!thread) { send({ id: msg.id, error: { code: -32000, message: 'no rollout found' } }); break; }
      if (control.missingRollout) { send({ id: msg.id, error: { code: -32000, message: `no rollout found for thread id ${p.threadId}` } }); break; }
      const last = thread.turns.at(-1);
      // Like real Codex after a process restart: a turn left inProgress by a dead
      // process cannot continue running in this new process.
      if (last && last.status === 'inProgress' && last.pid !== process.pid) {
        last.status = 'interrupted';
        save();
      }
      reply(msg.id, { thread: { id: thread.id, status: { type: last?.status === 'inProgress' && last.pid === process.pid ? 'active' : 'idle' } }, cwd: thread.cwd, model: 'mock-model' }); break;
    }
    case 'thread/turns/list': {
      if (control.listDelay) await new Promise(resolve => setTimeout(resolve, control.listDelay));
      const list = (state.threads[p.threadId]?.turns || []).slice().reverse().slice(0, p.limit || 1);
      const view = p.itemsView || 'summary';
      const projected = list.map((t) => {
        if (view === 'full' && !control.forceSummaryItems) {
          if (control.omitClientId) return { ...t, items: t.items.map(i => i.type === 'userMessage' ? { ...i, clientId: null } : i) };
          return t;
        }
        if (view === 'notLoaded') return { ...t, items: [], itemsView: 'notLoaded' };
        // Mirror real Codex TurnItemsView::Summary: opening userMessage + final agentMessage.
        const firstUser = t.items.find(i => i.type === 'userMessage');
        const lastAgent = [...t.items].reverse().find(i => i.type === 'agentMessage');
        const items = [firstUser, lastAgent].filter(Boolean).map(i => (i.type === 'userMessage' && control.omitClientId) ? { ...i, clientId: null } : i);
        return { ...t, itemsView: 'summary', items };
      });
      reply(msg.id, { data: projected, nextCursor: null }); break;
    }
    case 'turn/start': {
      if (control.failStart) { send({ id: msg.id, error: { code: -32000, message: 'synthetic turn/start failure' } }); break; }
      if (control.acceptStartDelay) await new Promise(resolve => setTimeout(resolve, control.acceptStartDelay));
      if (control.acceptStartGate) {
        const gatePath = path.join(home, 'accept-start.gate');
        while (!fs.existsSync(gatePath)) await new Promise(resolve => setTimeout(resolve, 10));
      }
      const thread = state.threads[p.threadId];
      if (thread.turns.at(-1)?.status === 'inProgress') {
        // A previous process cannot own a live turn in this fixture.
        thread.turns.at(-1).status = 'interrupted';
      }
      let task = {}; try { task = JSON.parse(p.input[0].text); } catch {}
      const turn = {
        id: 'turn-' + state.nextTurn++,
        pid: process.pid,
        status: 'inProgress',
        items: [{ id: 'user-' + state.nextTurn, clientId: p.clientUserMessageId || null, type: 'userMessage', content: [{ type: 'text', text: p.input[0].text }] }],
      };
      thread.turns.push(turn); save();
      event('turn/started', { threadId: thread.id, turn: { id: turn.id, status: turn.status } });
      emitItem(thread, turn, turn.items[0]);
      if (task.early) await perform(thread, turn, task);
      if (control.startDelay) await new Promise(resolve => setTimeout(resolve, control.startDelay));
      if (control.dropStartResponse) {
        // Request processed (turn started, item persisted), response never sent.
        if (!task.early) setImmediate(() => perform(thread, turn, task).catch(() => {}));
        break;
      }
      if (control.dropStartWithoutDelivery) {
        thread.turns.pop(); save();
        send({ id: msg.id, error: { code: -32000, message: 'synthetic dropStartWithoutDelivery' } });
        break;
      }
      reply(msg.id, { turn });
      if (!task.early) setImmediate(() => perform(thread, turn, task).catch(e => { process.stderr.write(e.stack); process.exit(1); }));
      break;
    }
    case 'turn/steer': {
      const thread = state.threads[p.threadId], turn = thread.turns.at(-1);
      if (!turn) { send({ id: msg.id, error: { code: -32600, message: 'no active turn to steer' } }); break; }
      const behavior = control.steerBehavior || 'default';
      if (behavior === 'complete_then_drop_response') {
        complete(thread, turn, control.completeText || 'completed before steer could land');
        break; // no response sent; steer definitely not delivered
      }
      if (behavior === 'complete_then_reject') {
        complete(thread, turn, control.completeText || 'original turn completed just before steer', 'completed');
        send({ id: msg.id, error: { code: -32600, message: `expected active turn id \`${turn.id}\` but found none (no active turn to steer)` } });
        break;
      }
      if (turn.status !== 'inProgress') {
        send({ id: msg.id, error: { code: -32600, message: 'no active turn to steer' } });
        break;
      }
      const text = p.input[0].text;
      const userItem = { id: 'steer-user-' + (++state.nextTurn) + '-' + Date.now(), clientId: p.clientUserMessageId || null, type: 'userMessage', content: [{ type: 'text', text }] };
      if (behavior !== 'drop_without_delivery' && behavior !== 'hang_no_delivery' && behavior !== 'complete_then_drop_response') {
        emitItem(thread, turn, userItem);
      }
      if (control.steerDelayMs) await new Promise(resolve => setTimeout(resolve, control.steerDelayMs));
      if (behavior === 'drop_response' || behavior === 'hang_after_delivery') {
        // Delivered and persisted, but response is never sent (client times out).
        if (behavior === 'drop_response' && control.completeAfterSteer !== false) {
          complete(thread, turn, 'steered completion: ' + text);
        }
        break;
      }
      if (behavior === 'drop_without_delivery') {
        send({ id: msg.id, error: { code: -32000, message: 'synthetic steer rejected before delivery' } });
        break;
      }
      if (behavior === 'hang_no_delivery') {
        // Never deliver to turn items and never reply -> client times out while turn stays inProgress.
        break;
      }
      reply(msg.id, { turnId: turn.id });
      if (behavior === 'steer_and_complete' || control.completeOnSteer) complete(thread, turn, control.steerReplyPrefix ? control.steerReplyPrefix + text : text);
      else if (!control.noDefaultSteerComplete) complete(thread, turn, control.steerReplyPrefix ? control.steerReplyPrefix + text : text);
      break;
    }
    case 'turn/interrupt': {
      const thread = state.threads[p.threadId], turn = thread.turns.find(t => t.id === p.turnId);
      reply(msg.id, {}); if (turn) complete(thread, turn, '', 'interrupted'); break;
    }
    default: send({ id: msg.id, error: { code: -32601, message: 'unsupported mock method' } });
  }
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim()) handle(JSON.parse(line)).catch(e => { process.stderr.write(e.stack); process.exit(1); });
});
process.stdin.on('end', () => process.exit(0));
