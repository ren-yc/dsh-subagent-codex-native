'use strict';

const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { isDeepStrictEqual } = require('node:util');
const { installAnchorFrom } = require('./store.cjs');
const { SERVICE_NAME } = require('./constants.cjs');

const original = (service) => service?.[Symbol.for('cordis.original')] || service;

async function scopeApi(ctx) {
  const anchor = installAnchorFrom(ctx);
  const loader = ctx.get?.('loader');
  if (anchor) return import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-scope')).href);
  if (loader?.import) return loader.import('@deepseek-ai/dsh-scope');
  // Without the public resolver, equal service targets cannot prove equal scopes.
  return { scopeOf: (context) => context, scopeChainOf: (scope) => [scope] };
}

/** One Cordis service realm, containing independently owned DSH scope layers. */
class RelayHostRegistry {
  constructor(ctx, label, scopes) {
    this.ctx = ctx;
    this.scopes = scopes;
    this.slots = new Map();
    this.owners = new Set();
    this.adapters = new WeakMap();
    this.presets = new WeakMap();
    const root = ctx[Symbol.for('cordis.root')] || ctx;
    this.serviceContext = label && root.isolate ? root.isolate(SERVICE_NAME, label) : root;
  }

  slotForContext(ctx, includeRoot = true) {
    const chain = [...this.scopes.scopeChainOf(this.scopes.scopeOf(ctx)), undefined];
    for (const scope of chain) {
      if (scope === undefined && !includeRoot) continue;
      const slot = this.slots.get(scope);
      // Pending owners reserve their scope while registration teardown awaits.
      if (slot?.owners.some((owner) => !owner.disposed)) return slot;
    }
    return undefined;
  }

  brokerForContext(ctx, candidates = this.activeBrokers()) {
    const slot = this.slotForContext(ctx);
    if (slot) {
      const owner = slot.active && !slot.active.disposed && candidates.includes(slot.active.broker)
        ? slot.active : slot.owners.findLast((entry) => !entry.disposed && candidates.includes(entry.broker));
      return owner?.broker;
    }
    // Without Cordis scope identities, only a single owner is unambiguous.
    if (!ctx?.[Symbol.for('cordis.root')] && candidates.length === 1) return candidates[0];
    return undefined;
  }

  activeBrokers() {
    return [...this.slots.values()].map((slot) => slot.active?.broker).filter((broker) => broker && !broker.disposed && !broker.suspended);
  }

  brokerForSession(id, candidates = this.activeBrokers()) {
    return this.findSessionBroker(id, candidates.filter((broker) => !broker.disposed && !broker.suspended));
  }

  // Guards may inspect pending owners without making them execution targets.
  brokerForSessionGuard(id) {
    return this.findSessionBroker(id, [...this.owners].filter((owner) => !owner.disposed && !owner.broker.disposed)
      .map((owner) => owner.broker));
  }

  findSessionBroker(id, candidates) {
    // Session discovery must include suspended owners: an available ancestor
    // may not see the live Session belonging to a scope that is handing off.
    const brokers = [...this.owners].filter((owner) => !owner.disposed).map((owner) => owner.broker);
    const seen = new Set();
    let sessionId = String(id);
    while (!seen.has(sessionId)) {
      seen.add(sessionId);
      const live = brokers.map((broker) => broker.resolveSessionContext(sessionId)).find(Boolean);
      if (!live) break;
      if (this.slotForContext(live.ctx, false)) return this.brokerForContext(live.ctx, candidates);
      const parent = live.session.header?.parentSession;
      if (parent === undefined) return this.brokerForContext(live.ctx, candidates);
      sessionId = String(parent);
    }
    return candidates.find((broker) => this.scopes.scopeOf(broker.ctx) === undefined);
  }

  async ensureService() {
    await this.closing;
    if (!this.holder) {
      const registry = this;
      this.holder = this.serviceContext.plugin({
        name: 'codex-native-relay-scoped-service',
        apply(ctx) {
          const target = { ctx, [Symbol.for('cordis.tracker')]: { property: 'ctx', noShadow: true } };
          const service = new Proxy(target, { get(value, key, receiver) {
            if (Reflect.has(value, key) || typeof key === 'symbol') return Reflect.get(value, key, receiver);
            if (key === 'brokerForSession') return (id) => registry.brokerForSession(id);
            if (key === 'brokerForSessionGuard') return (id) => registry.brokerForSessionGuard(id);
            // Keep the public broker fields readable while registration fibers
            // hand off. Pending owners stay suspended until their activation.
            const brokers = [...registry.owners].filter((owner) => !owner.disposed).map((owner) => owner.broker);
            const broker = registry.brokerForContext(receiver.ctx, brokers);
            if (key === 'broker') return broker;
            const member = broker?.[key];
            return typeof member === 'function' ? member.bind(broker) : member;
          } });
          ctx.provide(SERVICE_NAME, service);
        },
      });
    }
    await this.holder.await();
  }

  async releaseService() {
    if (this.owners.size || !this.holder) return;
    const fiber = this.holder;
    this.holder = undefined;
    this.closing = (async () => {
      await fiber.dispose();
      while (fiber.inertia) await fiber.inertia;
    })();
    await this.closing;
  }

  registrationContext(child, name) {
    const label = child[Symbol.for('cordis.isolate')]?.[name];
    return label && this.holder.ctx.isolate ? this.holder.ctx.isolate(name, label) : this.holder.ctx;
  }

  async acquirePreset(child, definition) {
    const service = this.registrationContext(child, 'agentPresets').get('agentPresets');
    return this.acquire(this.presets, service, definition.id, definition, () => service.register(definition));
  }

  async acquireAdapter(child, provider, adapter) {
    const service = this.registrationContext(child, 'llm').get('llm');
    const member = { adapter, broker: adapter.broker };
    return this.acquire(this.adapters, service, provider, member, (members) => {
      const registry = this;
      const shared = new Proxy(adapter, { get(target, key) {
        if (key === 'stream') return (request) => {
          const broker = registry.brokerForSession(request.sessionId, [...members].map((entry) => entry.broker));
          const selected = [...members].find((entry) => entry.broker === broker);
          if (!selected) throw new Error('codex-native-relay: no Host owns this child Session scope');
          return selected.adapter.stream(request);
        };
        const current = [...members][0]?.adapter || target;
        const value = current[key];
        return typeof value === 'function' ? value.bind(shared) : value;
      } });
      return service.registerAdapter([provider], shared);
    });
  }

  async acquire(pool, service, name, member, register) {
    const target = original(service);
    let entries = pool.get(target);
    if (!entries) pool.set(target, entries = new Map());
    let entry = entries.get(name);
    if (entry && pool === this.presets && !isDeepStrictEqual(entry.definition, member)) {
      throw new Error(`codex-native-relay: conflicting preset definition ${name}`);
    }
    if (entry && pool === this.adapters && [...entry.members].some((value) => value.adapter.model !== member.adapter.model)) {
      throw new Error(`codex-native-relay: conflicting relay model for provider ${name}`);
    }
    if (!entry) {
      entry = { members: new Set(), definition: member };
      entries.set(name, entry);
      entry.members.add(member);
      entry.ready = Promise.resolve().then(() => register(entry.members));
    } else entry.members.add(member);
    try { await entry.ready; } catch (error) {
      entry.members.delete(member);
      if (!entry.members.size && entries.get(name) === entry) entries.delete(name);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      entry.members.delete(member);
      if (entry.members.size) return;
      entries.delete(name);
      const dispose = await entry.ready;
      await dispose?.();
    };
  }
}

module.exports = { RelayHostRegistry, scopeApi };
