'use strict';

const path = require('node:path');
const {
  MODEL,
  PRESET_ID,
  PROVIDER,
  RELAY_TOOLS_SUBPATH,
  SERVICE_NAME,
  TOOL_NAME,
} = require('./constants.cjs');
const { RelayBroker } = require('./broker.cjs');
const { RelayLlmAdapter, assertRelayRoute } = require('./adapter.cjs');
const { isDelegatedChildHeader } = require('./identity.cjs');
const { mountRelaySubagentTool } = require('./mount-tool.cjs');
const { RelayHostRegistry, scopeApi } = require('./host-registry.cjs');
const hostOwners = new WeakMap();

async function waitForRetirement(broker) {
  if (!broker?.pendingRetirements.size) return;
  let timer;
  try {
    await Promise.race([broker.retirement, new Promise((resolve) => { timer = setTimeout(resolve, 1000); })]);
  } finally {
    clearTimeout(timer);
  }
}

// Registration fibers can move while a still-live predecessor keeps its broker.
// Serialize removal and installation so neither Cordis nor DSH sees duplicates.
function updateHost(slot) {
  const update = async () => {
    let next = slot.owners.findLast((owner) => !owner.disposed);
    if (slot.active === next) return;
    const old = slot.active;
    slot.active = undefined;
    if (old) {
      old.broker.suspend();
      slot.previous = old.broker;
    }
    if (old?.fiber) {
      await old.fiber.dispose();
      while (old.fiber.inertia) await old.fiber.inertia;
      old.fiber = undefined;
      old.installed = undefined;
    }
    await waitForRetirement(slot.previous);
    next = slot.owners.findLast((owner) => !owner.disposed);
    if (!next) return;
    next.broker.activate(slot.previous);
    next.fiber = next.ctx.plugin({
      name: 'codex-native-relay-host-owner',
      apply(child) { next.installed = registerRelayHost(child, next.config, next.broker, next.registry); },
    });
    slot.active = next;
    await next.fiber.await();
  };
  slot.tail = slot.tail.then(update, update);
  return slot.tail;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeRelayConfig(rawConfig) {
  if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== 'object' || Array.isArray(rawConfig))) {
    throw new Error('config.relay must be an object');
  }
  const raw = rawConfig || {};
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error('config.relay.enabled must be a boolean');
  }
  const enabled = raw.enabled === true;
  if (raw.exposeDirectTools !== undefined && typeof raw.exposeDirectTools !== 'boolean') {
    throw new Error('config.relay.exposeDirectTools must be a boolean');
  }
  if (raw.registerSubagentTool !== undefined && typeof raw.registerSubagentTool !== 'boolean') {
    throw new Error('config.relay.registerSubagentTool must be a boolean');
  }
  if (raw.maxDepth !== undefined && !(raw.maxDepth === 'provider-managed' || (Number.isInteger(raw.maxDepth) && raw.maxDepth >= 1))) {
    throw new Error("config.relay.maxDepth must be a positive integer or 'provider-managed'");
  }
  if (raw.uncertainBudgetMs !== undefined && (typeof raw.uncertainBudgetMs !== 'number' || !Number.isFinite(raw.uncertainBudgetMs) || raw.uncertainBudgetMs < 1000)) {
    throw new Error('config.relay.uncertainBudgetMs must be a finite number >= 1000');
  }
  const provider = raw.provider === undefined ? PROVIDER : raw.provider;
  const model = raw.model === undefined ? MODEL : raw.model;
  const preset = raw.preset === undefined ? PRESET_ID : raw.preset;
  if (!nonEmptyString(provider)) throw new Error('config.relay.provider must be a non-empty string');
  if (!nonEmptyString(model)) throw new Error('config.relay.model must be a non-empty string');
  if (!nonEmptyString(preset)) throw new Error('config.relay.preset must be a non-empty string');
  let waitSliceMs = 8000;
  if (raw.waitSliceMs !== undefined) {
    if (typeof raw.waitSliceMs !== 'number' || !Number.isFinite(raw.waitSliceMs) || raw.waitSliceMs <= 0) {
      throw new Error('config.relay.waitSliceMs must be a positive finite number');
    }
    waitSliceMs = raw.waitSliceMs;
  }
  let stateDir;
  if (raw.stateDir !== undefined) {
    if (!nonEmptyString(raw.stateDir) || !path.isAbsolute(raw.stateDir)) {
      throw new Error('config.relay.stateDir must be an absolute path');
    }
    stateDir = path.resolve(raw.stateDir);
  }
  return {
    enabled,
    exposeDirectTools: raw.exposeDirectTools === true,
    registerSubagentTool: raw.registerSubagentTool !== false,
    subagentToolName: 'subagent_codex',
    maxDepth: raw.maxDepth === undefined ? 1 : raw.maxDepth,
    uncertainBudgetMs: raw.uncertainBudgetMs === undefined ? 90000 : raw.uncertainBudgetMs,
    provider,
    model,
    preset,
    waitSliceMs,
    stateDir,
  };
}

function relayPresetDefinition(relay) {
  return {
    id: relay.preset,
    name: 'Codex Native Relay',
    description: 'DSH shell for a native Codex app-server worker; only the relay step tool is exposed.',
    order: 900,
    plugins: [
      {
        id: 'codex-native-relay-tool-registry',
        name: '@deepseek-ai/dsh-tool-registry-native',
        config: { allow: [TOOL_NAME] },
      },
      {
        id: 'codex-native-relay-tools',
        name: RELAY_TOOLS_SUBPATH,
      },
    ],
  };
}

/**
 * Register the relay host pieces on the Host plugin fiber.
 * Registers the deterministic adapter, relay preset, and Codex app-server broker.
 */
function applyRelayHost(ctx, config, options = {}) {
  const relay = config.relay;
  if (!relay?.enabled) return;
  const logger = ctx.logger;
  const deps = options.deps || options;
  const shareAux = typeof options.shareAux === 'function' ? options.shareAux : undefined;
  const broker = new RelayBroker({ config, baseConfig: config, deps, logger, ctx, shareAux });
  broker.suspend();
  const root = ctx[Symbol.for('cordis.root')] || ctx;
  const rootLabel = root[Symbol.for('cordis.isolate')]?.[SERVICE_NAME];
  const label = ctx[Symbol.for('cordis.isolate')]?.[SERVICE_NAME];
  const key = !label || label === rootLabel ? SERVICE_NAME : label;
  let owners = hostOwners.get(root);
  if (!owners) hostOwners.set(root, owners = new Map());
  const owner = { ctx, config, broker, disposed: false };
  let slot;
  let registry;
  if (!owners.has(key)) {
    const pending = scopeApi(ctx).then((scopes) => new RelayHostRegistry(ctx, label, scopes)).catch((error) => {
      if (owners.get(key) === pending) owners.delete(key);
      throw error;
    });
    owners.set(key, pending);
  }
  // Keep route protection alive while registration fibers are being replaced.
  ctx.on('llm/stream', (request, next) => {
    const sessionId = request?.sessionId === undefined ? undefined : String(request.sessionId);
    if (sessionId === undefined || !registry) return next();
    const active = registry.brokerForSession(sessionId);
    if (active && active !== broker) return next();
    const ownerBroker = active || registry.brokerForSessionGuard(sessionId);
    const header = ownerBroker?.sessionHeader(sessionId);
    if (!isDelegatedChildHeader(header, ownerBroker?.presetId)
      || (header.id !== undefined && String(header.id) !== sessionId)) return next();
    if (request.purpose === 'compaction') {
      throw new Error('codex-native-relay: DSH compaction is not supported for relay child sessions. Continue the existing Codex thread without running /compact; Codex manages its own conversation history.');
    }
    assertRelayRoute(request, ownerBroker.config.relay);
    if (!active) throw new Error('codex-native-relay: no Host owns this child Session scope');
    return next();
  }, { prepend: true });
  ctx.effect(() => async () => {
    owner.disposed = true;
    broker.dispose();
    if (!slot) { await ready.catch(() => {}); return; }
    registry.owners.delete(owner);
    slot.owners = slot.owners.filter((entry) => entry !== owner);
    await updateHost(slot);
    const releaseSlot = () => {
      if (!slot.owners.length && !slot.previous?.pendingRetirements.size && registry.slots.get(owner.scope) === slot) {
        registry.slots.delete(owner.scope);
      }
    };
    releaseSlot();
    // A later load in this scope must inherit an unconfirmed final unload too.
    if (!slot.owners.length && slot.previous?.pendingRetirements.size) void slot.previous.retirement.then(releaseSlot);
    await registry.releaseService();
  }, 'codex-native-relay.owner');
  const ready = (async () => {
    registry = await owners.get(key);
    if (owner.disposed) return;
    owner.registry = registry;
    owner.scope = registry.scopes.scopeOf(ctx);
    slot = registry.slots.get(owner.scope);
    if (!slot) registry.slots.set(owner.scope, slot = { owners: [], active: undefined, tail: Promise.resolve() });
    slot.owners.push(owner);
    registry.owners.add(owner);
    broker.ownsSession = (id) => registry.brokerForSession(id) === broker;
    await registry.ensureService();
    await updateHost(slot);
  })();
  ready.catch((err) => {
    if (!owner.disposed) logger?.warn?.(`codex-native-relay: host registration failed: ${String(err?.message || err)}`);
  });
  return { broker, ready, relayToolStatus: () => owner.installed?.relayToolStatus(),
    shareAuxToWorkers() {
      for (const state of broker.sessions.values()) {
        try { if (state.runtime) shareAux?.(state.runtime.controller); } catch {}
      }
    } };
}

function registerRelayHost(ctx, config, broker, registry) {
  const relay = config.relay;
  const logger = ctx.logger;
  broker.noteSubagentTool({});
  broker.notePreset({ registered: false });
  const adapter = new RelayLlmAdapter({
    broker,
    provider: relay.provider,
    model: relay.model,
    preset: relay.preset,
    logger,
  });

  let settleRegistration;
  const relayHandlePromise = new Promise((resolve) => { settleRegistration = resolve; });
  ctx.inject(['llm', 'agentPresets'], (child) => {
    child.effect(async () => {
      let disposeAdapter;
      let disposePreset;
      try {
        disposeAdapter = await registry.acquireAdapter(child, relay.provider, adapter);
        disposePreset = await registry.acquirePreset(child, relayPresetDefinition(relay));
        broker.notePreset({ registered: true, error: undefined });
        logger?.info?.(`codex-native-relay: adapter ${relay.provider}/${relay.model} and preset ${relay.preset} registered`);
        settleRegistration({ ok: true });
      } catch (err) {
        const message = String(err?.message || err);
        broker.notePreset({ registered: false, error: message });
        logger?.warn?.(`codex-native-relay: host setup failed: ${message}`);
        if (disposePreset) {
          try { await disposePreset(); } catch {}
        }
        try { await disposeAdapter?.(); } catch {}
        settleRegistration({ ok: false, error: message });
        throw err;
      }
      return async () => {
        if (disposePreset) {
          try { await disposePreset(); } catch {}
        }
        try { await disposeAdapter?.(); } catch {}
      };
    }, 'codex-native-relay.host');
  });

  // Mount subagent_codex in memory once adapter + preset registration settled.
  // Deferring until preset register resolves guarantees child agents never race
  // a half-registered preset. No YAML file is touched.
  let relayToolHandle = null;
  if (relay.registerSubagentTool !== false) {
    ctx.effect(() => {
      let cancelled = false;
      relayHandlePromise.then((reg) => {
        if (cancelled || !reg.ok) return;
        return mountRelaySubagentTool(ctx, relay, logger).then((res) => {
          if (cancelled) return;
          relayToolHandle = res;
          broker.noteSubagentTool?.(res);
        });
      }).catch((err) => {
        logger?.warn?.(`codex-native-relay: subagent tool mount error: ${String(err?.message || err)}`);
      });
      return () => {
        cancelled = true;
        relayToolHandle = undefined;
      };
    }, 'codex-native-relay.subagent-tool-mount');
  }

  return {
    broker,
    relayToolStatus: () => relayToolHandle,
  };
}

module.exports = {
  normalizeRelayConfig,
  relayPresetDefinition,
  applyRelayHost,
};
