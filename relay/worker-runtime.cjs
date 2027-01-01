'use strict';

/**
 * Factory for an independent Codex app-server client + controller pair used by
 * relay child workers. Relay workers never share thread state with the direct
 * `codex_*` tools' Controller; only policy helpers and app-server binary config
 * are shared.
 */
function createWorkerRuntime({ deps, config, logger, codexBin, onEvent }) {
  const client = new deps.AppServerClient({
    codexBin: codexBin || config.codexBin,
    launcher: config.launcher,
    prefixArgs: config.launcherPrefixArgs,
    fixedVersion: config.fixedVersion,
    clientName: config.clientName || 'codex-tui',
    extraArgs: config.extraArgs,
    defaultCwd: config.workspaceRoots[0],
    env: config.workerEnv,
  });
  const controller = new deps.Controller({
    config: {
      ...config,
      sandbox: config.sandbox,
      workspaceRoots: config.workspaceRoots,
    },
    client,
  });
  const offEvent = typeof onEvent === 'function' ? client.onEvent(onEvent) : null;
  return {
    client,
    controller,
    dispose() {
      if (offEvent) {
        try { offEvent(); } catch {}
      }
      try { controller.dispose(); } catch {}
      try { client.dispose(); } catch {}
    },
  };
}

module.exports = { createWorkerRuntime };
