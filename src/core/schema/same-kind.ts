import { entityKind } from 'drizzle-orm';

/**
 * `instanceof` for a base class that may be loaded more than once: a CommonJS
 * server and an ES module schema package each get their own copy of this library,
 * and a column made by one copy is still a column to the other.
 */
export function isSameKind(base: { readonly [entityKind]: string }, value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  for (let proto = Object.getPrototypeOf(value); proto; proto = Object.getPrototypeOf(proto)) {
    const type = Object.prototype.hasOwnProperty.call(proto, 'constructor') ? proto.constructor : undefined;
    if (typeof type === 'function' && Object.prototype.hasOwnProperty.call(type, entityKind) && type[entityKind] === base[entityKind]) {
      return true;
    }
  }
  return false;
}
