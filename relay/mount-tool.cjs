'use strict';

const { PRESET_ID } = require('./constants.cjs');

const TOOL_SUBAGENT_PKG = '@deepseek-ai/dsh-tool-subagent';

function isToolSubagentRowName(name) {
  if (typeof name !== 'string') return false;
  const n = name.replace(/\\/g, '/');
  if (n === TOOL_SUBAGENT_PKG) return true;
  return /\/dsh-tool-subagent(?:\/lib\/index\.(?:js|mjs|cjs)|$|[?#])/.test(n)
    || /\/@deepseek-ai\/dsh-tool-subagent(?:\/|$)/.test(n);
}

function rowToolName(entry) {
  const cfg = entry?.options?.config;
  if (!cfg || typeof cfg !== 'object') return 'subagent';
  return typeof cfg.toolName === 'string' && cfg.toolName ? cfg.toolName : 'subagent';
}

function isMatchingRelayToolConfig(cfg, expected) {
  if (!cfg || typeof cfg !== 'object') return false;
  return cfg.provider === 'spawn'
    && cfg.agentPreset === expected.agentPreset
    && cfg.agentOptions?.provider === expected.agentOptions.provider
    && cfg.agentOptions?.model === expected.agentOptions.model;
}

/**
 * Disable a loader entry strictly in memory without calling Entry.update() or
 * EntryGroup.remove() (both of which call tree.commit() and would write
 * `disabled: true` or delete rows into the user's YAML via cordis-plugin-include).
 */
async function disableEntryInMemory(entry) {
  entry.options = { ...entry.options, disabled: true };
  if (entry._initTask) {
    try { await entry._initTask; } catch {}
  }
  const fiber = entry.fiber;
  if (fiber) {
    try { await Promise.resolve(fiber.dispose()); } catch {}
    if (entry.fiber === fiber && !fiber.uid) entry.fiber = undefined;
  }
}

/**
 * Build a dedicated native DSH delegation tool definition for `subagent_codex`
 * backed by the `spawn` provider + relay preset. It calls `ctx.subagents.startActivation`
 * directly (the exact API `@deepseek-ai/dsh-tool-subagent` uses), so it inherits
 * DSH's catalog, naming, capacity, depth, completion notice and cold-resume
 * semantics, with a tool description that accurately describes Codex workers.
 */
function buildRelayDelegationTool({ toolName }) {
  return {
    name: toolName,
    description: [
      'Delegate a self-contained coding or research task to an independent local OpenAI Codex subagent (Codex CLI app-server with Codex\'s own native instructions, tools and login).',
      'The subagent runs in its own DSH continuable session and Codex thread; it does NOT share this conversation\'s context and does NOT use DSH shell/file tools.',
      'This tool starts it immediately and returns its name. When it finishes, its native completion notice with the final answer is delivered automatically.',
      'Use `send_message` to steer it while running or to continue the SAME Codex thread after it finishes. Use `interrupt_agent` to stop it and send new instructions afterwards.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent (lower-case letters, digits, hyphens, starting with a letter). Unique among subagents you create.',
        },
        prompt: {
          type: 'string',
          description: 'Complete, self-contained task instructions for Codex. Include all context, file paths and expected output format it needs; it cannot see this conversation.',
        },
      },
      required: ['description', 'prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          name: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
    },
    isConcurrencySafe: () => true,
  };
}

function makeDelegationPlugin({ toolName, relay, logger }) {
  const definition = buildRelayDelegationTool({ toolName, relay });
  return {
    name: 'codex-native-relay-delegation-tool',
    inject: ['tools', 'subagents'],
    apply(ctx) {
      const subagents = ctx.get('subagents');
      const maxDepth = relay.maxDepth === undefined ? 1 : relay.maxDepth;
      ctx.effect(() => ctx.tools.register({
        ...definition,
        async execute(args, exec) {
          const parent = exec?.agent;
          if (!parent) throw new Error(`${toolName} requires a calling parent agent`);
          if (!args || typeof args.prompt !== 'string' || !args.prompt.trim()) {
            throw new Error(`${toolName}: prompt must be a non-empty string`);
          }
          exec.signal?.throwIfAborted?.();
          const resolvedMaxDepth = typeof subagents.resolveMaxDepth === 'function'
            ? subagents.resolveMaxDepth(maxDepth)
            : (typeof maxDepth === 'number' ? maxDepth : undefined);
          const request = {
            provider: 'spawn',
            label: String(args.description || 'Codex subagent task').slice(0, 200),
            prompt: [{ type: 'text', text: args.prompt }],
            parent,
            agentPreset: relay.preset || PRESET_ID,
            agentOptions: {
              provider: relay.provider,
              model: relay.model,
            },
            signal: exec.signal,
            delivery: 'parent',
          };
          if (args.name) request.name = args.name;
          if (resolvedMaxDepth !== undefined) request.maxDepth = resolvedMaxDepth;
          const activation = await subagents.startActivation(request);
          logger?.info?.(`codex-native-relay: started relay subagent "${activation.name}" via ${toolName}`);
          return { kind: 'activation', name: activation.name };
        },
      }), `codex-native-relay.${toolName}`);
    },
  };
}

/**
 * Mount `subagent_codex` in memory:
 *  - Disables conflicting `tool-subagent` rows offering the same toolName in
 *    memory ONLY (never writes YAML; restores them on unload).
 *  - Registers a self-contained delegation tool plugin using `ctx.subagents`.
 */
async function mountRelaySubagentTool(ctx, relay, logger) {
  const expected = {
    toolName: relay.subagentToolName || 'subagent_codex',
    agentPreset: relay.preset,
    agentOptions: { provider: relay.provider, model: relay.model },
    maxDepth: relay.maxDepth ?? 1,
  };
  const loader = typeof ctx.get === 'function' ? ctx.get('loader') : undefined;
  const result = { mounted: false, reused: false, disabledRows: [], error: undefined };

  const handle = { disposed: false, mountedFiber: null, outerFiber: null, restoreEntries: [] };
  let cancelMount;
  let cleanupPromise;
  const safeDispose = async (fiber) => {
    if (!fiber || typeof fiber.dispose !== 'function') return;
    try { await Promise.resolve(fiber.dispose()); } catch {}
  };

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    handle.disposed = true;
    cancelMount?.();
    cleanupPromise = (async () => {
      if (handle.disableTask) {
        try { await handle.disableTask; } catch {}
      }
      if (handle.outerFiber) {
        await safeDispose(handle.outerFiber);
        handle.outerFiber = null;
      }
      if (handle.mountedFiber) {
        await safeDispose(handle.mountedFiber);
        handle.mountedFiber = null;
      }
      for (const { entry, originalOptions } of handle.restoreEntries.splice(0)) {
        if (entry.options.disabled === true && originalOptions.disabled !== true) {
          entry.options = originalOptions;
          try { await entry.refresh(); } catch (err) {
            logger?.warn?.(`codex-native-relay: failed to restore row ${originalOptions.id}: ${String(err?.message || err)}`);
          }
        }
      }
    })();
    return cleanupPromise;
  };
  ctx.effect(() => cleanup, 'codex-native-relay.subagent-tool');

  if (loader && typeof loader.entries === 'function') {
    const candidates = [...loader.entries()]
      .filter((entry) => isToolSubagentRowName(entry.options?.name) && rowToolName(entry) === expected.toolName);
    for (const entry of candidates) {
      if (handle.disposed) { await cleanup(); return result; }
      if (isMatchingRelayToolConfig(entry.options?.config, expected) && !entry.disabled) {
        result.reused = true;
        logger?.info?.(`codex-native-relay: reusing existing relay tool-subagent row ${entry.options.id}`);
        return result;
      }
      try {
        const originalOptions = { ...entry.options };
        handle.restoreEntries.push({ entry, originalOptions });
        handle.disableTask = disableEntryInMemory(entry);
        await handle.disableTask;
        handle.disableTask = null;
        if (handle.disposed) { await cleanup(); return result; }
        result.disabledRows.push(String(originalOptions.id));
        logger?.info?.(`codex-native-relay: disabled tool-subagent row "${originalOptions.id}" (provider=${String(originalOptions.config?.provider)}) in memory so "${expected.toolName}" is unique; YAML files were not modified`);
      } catch (err) {
        logger?.warn?.(`codex-native-relay: failed to disable conflicting row ${entry.options.id}: ${String(err?.message || err)}`);
      }
    }
  }

  const inject = ['tools', 'subagents'];
  if (handle.disposed) { await cleanup(); return result; }
  try {
    const plugin = makeDelegationPlugin({ toolName: expected.toolName, relay, logger });
    await new Promise((resolve, reject) => {
      let done = false;
      cancelMount = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error('delegation tool mount disposed'));
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(`timed out waiting for ${inject.join(', ')} to mount ${expected.toolName}`));
      }, 15000);
      timer.unref?.();

      const f = ctx.inject(inject, (scoped) => {
        if (handle.disposed) return;
        const inner = scoped.plugin(plugin);
        if (handle.disposed) { void safeDispose(inner); return; }
        handle.mountedFiber = inner;
        inner.await().then(() => {
          if (done || handle.disposed) return;
          done = true;
          clearTimeout(timer);
          if (inner.uid === null || inner._error) reject(inner._error || new Error('delegation tool fiber disposed'));
          else {
            result.mounted = true;
            resolve();
          }
        }, (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(err);
        });
      });
      handle.outerFiber = f;
    });
    logger?.info?.(`codex-native-relay: mounted "${expected.toolName}" (spawn + preset ${expected.agentPreset}, route ${relay.provider}/${relay.model})`);
  } catch (err) {
    result.error = String(err?.message || err);
    logger?.error?.(`codex-native-relay: failed to mount ${expected.toolName}: ${result.error}`);
    await cleanup();
  }
  return result;
}

module.exports = {
  mountRelaySubagentTool,
  isToolSubagentRowName,
  disableEntryInMemory,
  makeDelegationPlugin,
};
