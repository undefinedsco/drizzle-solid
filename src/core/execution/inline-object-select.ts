import type { SPARQLQuery } from '../ast-to-sparql';
import type { InlineObjectRead } from '../select-plan';

const LINK = '__inlineLink';
const CHILD = '__inlineChild';
const PREDICATE = '__inlinePredicate';
const VALUE = '__inlineValue';

/**
 * Extend a SELECT so that it also returns the inline objects of its rows.
 *
 * The original query, with its ORDER BY and LIMIT, becomes a subquery. The facts
 * of an inline object are joined to it afterwards, so they never count as rows.
 * Returns undefined when the order of the rows could not be kept.
 */
export function withInlineObjects(query: SPARQLQuery, read: InlineObjectRead): SPARQLQuery | undefined {
  const start = query.query.search(/^SELECT\s/m);
  if (start < 0 || /^SELECT\s+DISTINCT\s/m.test(query.query)) {
    return undefined;
  }
  const prologue = query.query.slice(0, start);
  let inner = query.query.slice(start);

  const orderBy = /^ORDER BY .*$/m.exec(inner)?.[0];
  if (orderBy) {
    const projection = /^SELECT\s+([^{]*?)\s+WHERE\s/.exec(inner)?.[1];
    if (projection === undefined) {
      return undefined;
    }
    if (projection !== '*') {
      const projected = new Set(projection.match(/\?\w+/g) ?? []);
      const missing = [...new Set(orderBy.match(/\?\w+/g) ?? [])].filter((variable) => !projected.has(variable));
      if (missing.length > 0) {
        inner = inner.replace(projection, `${projection} ${missing.join(' ')}`);
      }
    }
  }

  const links = read.predicates.map((predicate) => `<${predicate}>`).join(' ');
  return {
    ...query,
    query: `${prologue}SELECT * WHERE {
  {
${inner}
  }
  OPTIONAL {
    VALUES ?${LINK} { ${links} }
    ?subject ?${LINK} ?${CHILD}.
    OPTIONAL { ?${CHILD} ?${PREDICATE} ?${VALUE}. }
  }
}${orderBy ? `\n${orderBy}` : ''}`,
  };
}

/**
 * Separate the facts of inline objects from the rows they were joined to.
 *
 * A subject with several values of another column has several rows, and each of
 * them carries all facts. A graph holds a fact once, so repeated ones are dropped.
 */
export function splitInlineObjects(joined: any[], read: InlineObjectRead): any[] {
  const rows = new Map<string, any>();
  const facts = new Map<string, any>();
  for (const { [LINK]: linkPred, [CHILD]: child, [PREDICATE]: pred, [VALUE]: obj, ...row } of joined) {
    const key = JSON.stringify(row);
    if (!rows.has(key)) {
      rows.set(key, row);
    }
    if (linkPred !== undefined && child !== undefined) {
      const fact = { parent: row.subject, linkPred, child, pred, obj };
      facts.set(JSON.stringify(fact), fact);
    }
  }
  read.bindings = Array.from(facts.values());
  return Array.from(rows.values());
}
