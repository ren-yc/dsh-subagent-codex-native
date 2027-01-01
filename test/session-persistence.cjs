'use strict';
require('./guard.cjs');

// Separate live events and durable copies so the relay must flush and read the
// public backend rather than deriving a durability claim from Session memory.
function sessionPersistenceFixture(header, events = []) {
  const session = {
    id: header.id,
    header: Object.freeze({ version: 4, createdAt: 1, ...header }),
    events, seq: events.length, inheritedEventCount: 0, firstLifecycleSeq: 0,
    async readEvents() { return events; },
  };
  let durable;
  const backend = {
    identity: Symbol('test-session-persistence'),
    async flush() { durable = JSON.parse(JSON.stringify({ header: session.header, events })); },
    async open(id, access) {
      if (!durable || id !== session.id) throw new Error('no persisted Session writer');
      const captured = JSON.parse(JSON.stringify(durable));
      return {
        id, access, header: captured.header, inheritedEventCount: 0,
        async read(seq, length) { return { events: captured.events.slice(seq, seq + length), eventState: 'detached' }; },
        async close() {},
      };
    },
  };
  const sessions = { get: (id) => id === session.id ? session : undefined };
  const childCtx = { get: (name) => name === 'sessionPersistence' ? backend : name === 'sessions' ? sessions : undefined };
  const agent = { id: session.id, session, ctx: childCtx };
  const agents = { get: (id) => id === agent.id ? agent : undefined };
  const ctx = { get: (name) => name === 'sessions' ? sessions : name === 'agents' ? agents : undefined, on: () => () => {} };
  const recordApi = {
    appendPluginRecord(target, type, data) {
      if (target !== session) throw new Error('wrong Session object');
      const seq = events.length;
      events.push({ type, data: JSON.parse(JSON.stringify(data)), seq, ignorable: true });
      session.seq = events.length;
      return seq;
    },
  };
  return { session, ctx, recordApi, backend, agent };
}

module.exports = { sessionPersistenceFixture };
