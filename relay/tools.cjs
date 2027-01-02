'use strict';

const { SERVICE_NAME, TOOL_NAME } = require('./constants.cjs');
const { assertRelayRoute } = require('./adapter.cjs');
const { isDelegatedChildHeader } = require('./identity.cjs');

const name = 'codex-native-relay-tools';
const inject = ['tools', SERVICE_NAME];

function renderRelayResult(value) {
  const v = value || {};
  const status = String(v.status || 'unknown');
  let line;
  if (status === 'running') {
    const secs = typeof v.elapsedMs === 'number' ? ` (${Math.round(v.elapsedMs / 1000)}s elapsed` : '';
    const cmds = typeof v.commandsRun === 'number' && v.commandsRun > 0 ? `${secs ? ', ' : ' ('}${v.commandsRun} command(s) run` : '';
    const closeParen = secs || cmds ? ')' : '';
    line = `Codex worker is still running${secs}${cmds}${closeParen}${v.progress ? `: ${String(v.progress).slice(0, 200)}` : '.'}`;
  } else if (status === 'waitingForInput') {
    line = 'Codex worker is waiting for input.';
  } else if (status === 'uncertain') {
    line = 'Codex worker submission status is being reconciled; polling without resending.';
  } else if (status === 'yield-turn') {
    line = 'Yielding current turn to admit queued user message.';
  } else {
    const preview = typeof v.text === 'string' && v.text.length > 160 ? `${v.text.slice(0, 160)}...` : (v.text || '');
    line = `Codex worker ${status}${preview ? `: ${preview}` : ''}`;
  }
  const json = JSON.stringify(v);
  return [{ type: 'text', text: `${line}\n\n\`\`\`json\n${json}\n\`\`\`` }];
}

function apply(ctx) {
  const service = ctx.get(SERVICE_NAME);
  if (!service) throw new Error('codex-native-relay-tools: host relay service is unavailable');
  const brokerFor = (id) => typeof service.brokerForSession === 'function' ? service.brokerForSession(id) : service;
  const tools = ctx.get('tools');
  if (!tools) throw new Error('codex-native-relay-tools: tools service is unavailable');

  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    const sessionId = agent?.id === undefined ? undefined : String(agent.id);
    const active = sessionId === undefined ? undefined : brokerFor(sessionId);
    const broker = active || (sessionId === undefined ? undefined : service.brokerForSessionGuard?.(sessionId));
    if (!broker) return next();
    const header = sessionId === undefined ? undefined : broker.sessionHeader(sessionId);
    if (!isDelegatedChildHeader(header, broker.presetId)
      || (header.id !== undefined && String(header.id) !== sessionId)) return next();
    assertRelayRoute(modelSelection, broker.config.relay);
    if (!active) throw new Error('codex-native-relay: no Host owns this child Session scope');
    return next();
  }, { prepend: true });

  const definition = {
    name: TOOL_NAME,
    description: 'Advance the local Codex native worker bound to this child session. This is the only tool available inside the Codex relay preset; the host broker owns the worker state. Pass the `poll` sequence number given to you so each call is distinct.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        poll: {
          type: 'integer',
          description: 'Monotonic poll sequence number provided by the relay driver to distinguish progress checks.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderRelayResult(value),
    },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (!exec || !exec.agent) {
        throw new Error('codex_relay_step requires a calling child Agent');
      }
      const broker = brokerFor(exec.agent.id);
      if (!broker) throw new Error('codex_relay_step: no Host owns this child Session scope');
      if (args?.poll !== undefined && (!Number.isSafeInteger(args.poll) || args.poll < 1)) {
        throw new Error('codex_relay_step: poll must be a positive safe integer');
      }
      const visibleTools = tools.getAll(exec.agent).map((tool) => tool.name);
      const hiddenNames = ['bash', 'pwsh', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'workflow', 'run_code', 'skill', 'web_fetch'];
      const hiddenToolsVisible = Object.fromEntries(hiddenNames.map((n) => [n, Boolean(tools.get(n, exec.agent))]));
      return broker.step({
        sessionId: exec.agent.id,
        exec,
        visibleTools,
        hiddenToolsVisible,
      });
    },
  };

  ctx.effect(() => ctx.tools.register(definition), 'codex-native-relay.tools');
}

module.exports = { name, inject, apply, renderRelayResult };
