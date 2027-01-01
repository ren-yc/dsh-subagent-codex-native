'use strict';

const { SERVICE_NAME, TOOL_NAME } = require('./constants.cjs');

const name = 'codex-native-relay-tools';
const inject = ['tools', SERVICE_NAME];

function apply(ctx) {
  const broker = ctx.get(SERVICE_NAME);
  if (!broker) throw new Error('codex-native-relay-tools: host relay service is unavailable');
  const tools = ctx.get('tools');
  if (!tools) throw new Error('codex-native-relay-tools: tools service is unavailable');

  const definition = {
    name: TOOL_NAME,
    description: 'Advance the local Codex native worker bound to this child session. This is the only tool available inside the Codex relay preset; the host broker owns the worker state.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => false,
    execute: async (_args, exec) => {
      if (!exec || !exec.agent) {
        throw new Error('codex_relay_step requires a calling child Agent');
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

module.exports = { name, inject, apply };
