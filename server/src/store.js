import { maskPhone } from './phone.js';

export function createStore() {
  const calls = new Map();
  return {
    create(record) {
      calls.set(record.id, record);
      return record;
    },
    update(id, patch) {
      const cur = calls.get(id);
      if (!cur) return null;
      const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      calls.set(id, next);
      return next;
    },
    get(id) { return calls.get(id) || null; },
    list() { return [...calls.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)); },
    findByExtra(extra) {
      return [...calls.values()].find((c) => c.id === extra || c.providerExtra === extra) || null;
    }
  };
}

export function publicCall(call) {
  if (!call) return null;
  const { phone, ...rest } = call;
  return { ...rest, phoneMasked: maskPhone(phone), phone };
}
