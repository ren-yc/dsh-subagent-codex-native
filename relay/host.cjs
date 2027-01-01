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
  ctx.provide(SERVICE_NAME, broker);
  ctx.effect(() => () => broker.dispose(), 'codex-native-relay.broker');
  ctx.on('llm/stream', (request, next) => {
    const sessionId = request?.sessionId === undefined ? undefined : String(request.sessionId);
    const header = sessionId === undefined ? undefined : broker.sessionHeader(sessionId);
    if (!isDelegatedChildHeader(header, relay.preset)
      || (header.id !== undefined && String(header.id) !== sessionId)) return next();
    if (request.purpose === 'compaction') {
      throw new Error('codex-native-relay: DSH compaction is not supported for relay child sessions. Continue the existing Codex thread without running /compact; Codex manages its own conversation history.');
    }
    assertRelayRoute(request, relay);
    return next();
  }, { prepend: true });

  const runtimes = new Set();
  const originalEnsure = broker.ensureRuntime.bind(broker);
  broker.ensureRuntime = (sessionId) => {
    const runtime = originalEnsure(sessionId);
    runtimes.add(runtime);
    return runtime;
  };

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
        disposeAdapter = child.llm.registerAdapter([relay.provider], adapter);
        disposePreset = await child.agentPresets.register(relayPresetDefinition(relay));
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
        try { disposeAdapter?.(); } catch {}
        settleRegistration({ ok: false, error: message });
        throw err;
      }
      return async () => {
        if (disposePreset) {
          try { await disposePreset(); } catch {}
        }
        try { disposeAdapter?.(); } catch {}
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
    shareAuxToWorkers() {
      if (typeof shareAux !== 'function') return;
      for (const runtime of runtimes) {
        try { shareAux(runtime.controller); } catch {}
      }
    },
  };
}

module.exports = {
  normalizeRelayConfig,
  relayPresetDefinition,
  applyRelayHost,
};
