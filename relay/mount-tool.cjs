'use strict';

const { PRESET_ID } = require('./constants.cjs');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { isDeepStrictEqual } = require('node:util');

const TOOL_SUBAGENT_PKG = '@deepseek-ai/dsh-tool-subagent';
const mountOwners = new Set();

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
    && cfg.agentOptions?.model === expected.agentOptions.model
    && Object.entries(cfg.agentOptions).every(([key, value]) => key === 'provider' || key === 'model' || value === undefined)
    && Object.hasOwn(cfg, 'maxDepth') && cfg.maxDepth === expected.maxDepth
    && cfg.modelSelection !== true
    && (cfg.allowedAgentPresets === undefined
      || (Array.isArray(cfg.allowedAgentPresets) && cfg.allowedAgentPresets.length === 1
        && cfg.allowedAgentPresets[0] === expected.agentPreset));
}

// Loader updates can mutate the replaced options in place. Keep an independent
// snapshot as well as its identity so unload never overwrites such an update.
function snapshotOptions(value, seen = new Map()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value)
    ? Object.setPrototypeOf([], Object.getPrototypeOf(value)) : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if ('value' in descriptor) descriptor.value = snapshotOptions(descriptor.value, seen);
    Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}

/**
 * Disable a loader entry strictly in memory without calling Entry.update() or
 * EntryGroup.remove() (both of which call tree.commit() and would write
 * `disabled: true` or delete rows into the user's YAML via cordis-plugin-include).
 */
async function disableEntryInMemory(entry, disabledOptions = { ...entry.options, disabled: true }) {
  entry.options = disabledOptions;
  if (entry._initTask) {
    try { await entry._initTask; } catch {}
  }
  const fiber = entry.fiber;
  if (fiber) {
    await fiber.dispose();
    if (fiber.uid !== null) throw new Error('conflicting tool fiber did not release');
    if (entry.fiber === fiber) entry.fiber = undefined;
  }
  if (entry.fiber && entry.fiber.uid !== null) throw new Error('conflicting tool fiber was replaced during disposal');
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
    host: 'independent',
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
    agentPreset: relay.preset || PRESET_ID,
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
    await fiber.dispose();
    while (fiber.inertia) await fiber.inertia;
    if (fiber.uid !== null) throw new Error('delegation tool fiber did not release');
  };

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    handle.disposed = true;
    cancelMount?.();
    cleanupPromise = (async () => {
      // Predecessor failures must not skip this handle's own-fiber teardown.
      const predecessorFailures = [];
      try { await handle.predecessor; } catch (err) { predecessorFailures.push(err); }
      // Close the injection before waiting for imports or restoring rows, so
      // late service arrivals cannot install another delegation tool.
      const failures = [];
      if (handle.outerFiber) {
        try { await safeDispose(handle.outerFiber); } catch (err) { failures.push(err); }
        handle.outerFiber = null;
      }
      if (handle.mountedFiber) {
        try { await safeDispose(handle.mountedFiber); } catch (err) { failures.push(err); }
        handle.mountedFiber = null;
      }
      if (handle.disableTask) {
        try { await handle.disableTask; } catch {}
      }
      // A failed own-fiber teardown cannot safely re-enable competing tools.
      if (failures.length) throw new AggregateError([...predecessorFailures, ...failures], 'delegation tool cleanup failed');
      mountOwners.delete(handle);
      for (const { entry, context, originalOptions, disabledOptions, snapshot } of handle.restoreEntries.splice(0)) {
        const store = entry.parent?.tree?.store;
        if (entry.context === context
          && (!store || store[originalOptions.id] === entry)
          && entry.options === disabledOptions && isDeepStrictEqual(entry.options, snapshot)) {
          entry.options = originalOptions;
          try { await entry.refresh(); } catch (err) {
            logger?.warn?.(`codex-native-relay: failed to restore row ${originalOptions.id}: ${String(err?.message || err)}`);
            failures.push(err);
          }
        }
      }
      if (predecessorFailures.length || failures.length) {
        throw new AggregateError([...predecessorFailures, ...failures],
          predecessorFailures.length ? 'delegation tool predecessor cleanup failed' : 'conflicting row restoration failed');
      }
    })();
    return cleanupPromise;
  };
  ctx.effect(() => cleanup, 'codex-native-relay.subagent-tool');
  handle.cleanup = cleanup;

  const inject = ['tools', 'subagents'];
  const registrationScope = async (scoped) => {
    const anchor = scoped.get('profileContext')?.installAnchor
      || scoped.get('pluginPackages')?.resolution?.installAnchor;
    if (!anchor && typeof loader?.import !== 'function') {
      // A shared tools service alone does not prove an equal DSH scope.
      return (active) => active === scoped;
    }
    const load = anchor
      ? (name) => import(pathToFileURL(createRequire(anchor).resolve(name)).href)
      : (name) => loader.import(name);
    const [{ Context }, { scopeOf }] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-scope'),
    ]);
    return (active) => active && scoped[Context.root] !== undefined
      && active[Context.root] === scoped[Context.root]
      && active[Context.isolate]?.tools !== undefined
      && active[Context.isolate].tools === scoped[Context.isolate]?.tools
      && active.get('tools') !== undefined && scoped.get('tools') !== undefined
      && scopeOf(active) === scopeOf(scoped);
  };
  const prepareRows = async (scoped, sameLayer) => {
    if (!loader || typeof loader.entries !== 'function') return null;
    // entries() already includes nested Loader trees in stable Loader order.
    const candidates = [...loader.entries()]
      .filter((entry) => isToolSubagentRowName(entry.options?.name) && rowToolName(entry) === expected.toolName);
    const rows = [];
    for (const entry of candidates) {
      if (handle.disposed) return null;
      if (entry.disabled || entry.options.disabled === true) continue;
      if (entry._initTask) {
        await entry._initTask;
      }
      if (handle.disposed) return null;
      const fiber = entry.fiber;
      if (!fiber || fiber.uid === null || !sameLayer(fiber.ctx)
        || !isToolSubagentRowName(entry.options.name) || rowToolName(entry) !== expected.toolName) continue;
      rows.push({ entry, fiber, options: entry.options });
    }
    const keeper = rows.find(({ entry, fiber }) => fiber.state === 2 && !fiber._error
      && isMatchingRelayToolConfig(entry.options.config, expected)
      && isMatchingRelayToolConfig(fiber.effectiveConfig, expected)
      && fiber.ctx.get('subagents')?.getProvider?.('spawn') !== undefined);
    for (const { entry, fiber, options } of rows) {
      if (handle.disposed) return null;
      if (entry === keeper?.entry) continue;
      if (entry.options !== options || entry.fiber !== fiber || !sameLayer(fiber.ctx)
        || !isToolSubagentRowName(entry.options.name) || rowToolName(entry) !== expected.toolName) {
        throw new Error('conflicting tool row changed during mount');
      }
      const originalOptions = entry.options;
      const disabledOptions = { ...originalOptions, disabled: true };
      const record = {
        entry, context: entry.context, originalOptions, disabledOptions, snapshot: snapshotOptions(disabledOptions),
      };
      handle.restoreEntries.push(record);
      handle.disableTask = disableEntryInMemory(entry, disabledOptions);
      try { await handle.disableTask; } finally { handle.disableTask = null; }
      if (entry.options !== disabledOptions || !isDeepStrictEqual(entry.options, record.snapshot)) {
        throw new Error('conflicting tool row changed while being disabled');
      }
      result.disabledRows.push(String(originalOptions.id));
      logger?.info?.(`codex-native-relay: disabled tool-subagent row "${originalOptions.id}" in memory so "${expected.toolName}" is unique; YAML files were not modified`);
    }
    if (keeper && (keeper.entry.fiber !== keeper.fiber || keeper.fiber.state !== 2
      || keeper.entry.disabled || !sameLayer(keeper.fiber.ctx)
      || !isToolSubagentRowName(keeper.entry.options.name) || rowToolName(keeper.entry) !== expected.toolName
      || !isMatchingRelayToolConfig(keeper.entry.options.config, expected)
      || !isMatchingRelayToolConfig(keeper.fiber.effectiveConfig, expected))) {
      throw new Error('relay tool keeper changed during mount');
    }
    return keeper?.entry || null;
  };

  try {
    const plugin = makeDelegationPlugin({ toolName: expected.toolName, relay, logger });
    await new Promise((resolve, reject) => {
      let done = false;
      let initializing = false;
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
        if (handle.disposed || done || initializing) return;
        initializing = true;
        const initialize = async () => {
          const sameLayer = await registrationScope(scoped);
          if (handle.disposed || done) return;
          const previous = [...mountOwners].findLast((owner) => owner.toolName === expected.toolName && sameLayer(owner.context));
          handle.context = scoped;
          handle.toolName = expected.toolName;
          mountOwners.add(handle);
          // Retire the exact previous registration before taking its name. Its
          // idempotent cleanup also releases row ownership for the new mount.
          handle.predecessor = previous?.cleanup();
          await handle.predecessor;
          if (handle.disposed || done) return;
          const keeper = await prepareRows(scoped, sameLayer);
          if (handle.disposed || done) return;
          if (keeper) {
            result.reused = true;
            logger?.info?.(`codex-native-relay: reusing existing relay tool-subagent row ${keeper.options.id}`);
            return;
          }
          // The owner keeps the tool fiber across injection-service reloads;
          // the tool's own inject declaration manages its active lifetime.
          const inner = ctx.plugin(plugin);
          handle.mountedFiber = inner;
          await inner.await();
          if (inner.uid === null || inner._error || inner.state !== 2) throw inner._error || new Error('delegation tool fiber is inactive');
          if (!handle.disposed && !done) result.mounted = true;
        };
        initialize().then(() => {
          if (done || handle.disposed) return;
          done = true;
          clearTimeout(timer);
          resolve();
        }, (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(err);
        });
      });
      handle.outerFiber = f;
    });
    if (result.mounted) logger?.info?.(`codex-native-relay: mounted "${expected.toolName}" (spawn + preset ${expected.agentPreset}, route ${relay.provider}/${relay.model})`);
  } catch (err) {
    result.mounted = false;
    result.reused = false;
    result.error = String(err?.message || err);
    logger?.error?.(`codex-native-relay: failed to mount ${expected.toolName}: ${result.error}`);
    try { await cleanup(); } catch (cleanupError) {
      result.error += `; ${String(cleanupError?.message || cleanupError)}`;
      logger?.error?.(`codex-native-relay: ${result.error}`);
    }
  }
  return result;
}

module.exports = {
  mountRelaySubagentTool,
  isToolSubagentRowName,
  disableEntryInMemory,
  makeDelegationPlugin,
};
