import { describe, expect, it, vi } from 'vitest';
import { asc, desc, drizzle } from '../../../src/index';
import { withInlineObjects } from '../../../src/core/execution/inline-object-select';
import { object, podTable, string } from '../../../src/core/schema';

const ns = 'https://example.org/ns#';
const pod = 'https://pod.example/';
const uri = (value: string) => ({ type: 'uri', value });
const literal = (value: string) => ({ type: 'literal', value });

const table = (columns: Record<string, any> = {}) => podTable('Note', {
  id: string('id').primaryKey(),
  title: string('title').predicate('https://schema.org/name'),
  metadata: object('metadata').predicate(`${ns}metadata`),
  ...columns,
}, {
  type: `${ns}Note`, base: `${pod}notes/`, sparqlEndpoint: '/notes/-/sparql',
  namespace: { prefix: 'ex', uri: ns }, subjectTemplate: '{id}.ttl#this',
});

function setup(bindings: Record<string, unknown>[], inlineObjectsFromEndpoint = true) {
  const requests: string[] = [];
  const fetch = vi.fn(async (input: any, init: any = {}) => {
    const url = new URL(String(input.url ?? input));
    requests.push(init.body ?? url.searchParams.get('query') ?? `${init.method ?? 'GET'} ${url.pathname}`);
    return new Response(JSON.stringify({ head: {}, results: { bindings } }), { headers: { 'content-type': 'application/sparql-results+json' } });
  });
  const db = drizzle({ fetch, info: { webId: `${pod}profile/card#me`, isLoggedIn: true } } as any, { podUrl: pod, resourcePreparation: 'off', inlineObjectsFromEndpoint } as any);
  return { db, requests };
}

const row = (name: string, facts: Array<[string, string]>) => facts.length === 0
  ? [{ subject: uri(`${pod}notes/${name}.ttl#this`), title: literal(name) }]
  : facts.map(([key, value]) => ({
    subject: uri(`${pod}notes/${name}.ttl#this`), title: literal(name), metadata: uri(`${pod}notes/${name}.ttl#meta`),
    __inlineLink: uri(`${ns}metadata`), __inlineChild: uri(`${pod}notes/${name}.ttl#meta`), __inlinePredicate: uri(`${ns}${key}`), __inlineValue: literal(value),
  }));

describe('a select with inline objects on an endpoint', () => {
  it('reads rows and objects in one query, and the limit counts rows', async () => {
    const notes = table();
    const { db, requests } = setup([...row('b', [['color', 'red'], ['size', 'big']]), ...row('a', []), ...row('c', [['color', 'blue']])]);

    const rows = await db.select().from(notes).orderBy(desc(notes.title as any)).limit(3).execute() as any[];

    expect(requests).toHaveLength(1);
    const [query] = requests;
    expect(query.indexOf('LIMIT 3')).toBeLessThan(query.indexOf('__inlineLink'));
    expect(query).toContain(`VALUES ?__inlineLink { <${ns}metadata> }`);
    expect(query.trimEnd().split('\n').at(-1)).toMatch(/^ORDER BY/);
    expect(rows.map(({ title, metadata }) => [title, metadata?.color, metadata?.size])).toEqual([['b', 'red', 'big'], ['a', undefined, undefined], ['c', 'blue', undefined]]);
    expect(rows.some((entry) => Object.keys(entry).some((key) => key.startsWith('__inline')))).toBe(false);
  });

  it('sends the plain query and reads the document unless that is turned on', async () => {
    const notes = table();
    const { db, requests } = setup([{ subject: uri(`${pod}notes/a.ttl#this`), title: literal('a'), metadata: uri(`${pod}notes/a.ttl#meta`) }], false);

    await db.select().from(notes).execute().catch(() => undefined);

    expect(requests[0]).toContain('SELECT');
    expect(requests.some((request) => request.includes('__inline'))).toBe(false);
    expect(requests).toContain('GET /notes/a.ttl');
  });

  it('keeps the facts of an object once when another column has several values', async () => {
    const notes = table({ readers: string('readers').array().predicate(`${ns}reader`) });
    const facts: Array<[string, string]> = [['color', 'red'], ['size', 'big']];
    const { db } = setup(['anna', 'ben', 'cleo'].flatMap((reader) => row('a', facts).map((entry) => ({ ...entry, readers: literal(reader) }))));

    const rows = await db.select().from(notes).execute() as any[];

    expect(rows).toHaveLength(1);
    expect(rows[0].readers).toEqual(['anna', 'ben', 'cleo']);
    expect(rows[0].metadata).toMatchObject({ color: 'red', size: 'big' });
  });

  it('keeps several values of one fact', async () => {
    const notes = table();
    const { db } = setup(row('a', [['tag', 'x'], ['tag', 'y']]));

    const [note] = await db.select().from(notes).execute() as any[];

    expect(note.metadata.tag).toEqual(['x', 'y']);
  });

  it('leaves the query alone when no inline object is selected', async () => {
    const notes = table();
    const { db, requests } = setup(row('a', []));

    const rows = await db.select({ title: notes.title } as any).from(notes).execute();

    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toContain('__inline');
    expect(rows).toEqual([{ title: 'a' }]);
  });

  it('reads lists of objects separately, because each entry is a row', async () => {
    const notes = table({ parts: object('parts').array().predicate(`${ns}parts`) });
    const { db, requests } = setup(row('a', []).concat(row('b', [])));

    await db.select().from(notes).orderBy(asc(notes.title as any)).execute();

    expect(requests).toHaveLength(2);
    expect(requests.every((query) => !query.includes('__inlineLink'))).toBe(true);
  });

  it('keeps an order by a column that was not selected, and does not touch DISTINCT', () => {
    const read = { predicates: [`${ns}metadata`] };
    const base = { type: 'SELECT' as const, prefixes: {} };
    const ordered = withInlineObjects({ ...base, query: 'PREFIX ex: <urn:x>\nSELECT ?subject ?metadata WHERE { ?subject ex:at ?createdAt. }\nORDER BY DESC (?createdAt)\nLIMIT 2' }, read);
    expect(ordered?.query).toContain('SELECT ?subject ?metadata ?createdAt WHERE');
    expect(ordered?.query.startsWith('PREFIX ex: <urn:x>\nSELECT * WHERE')).toBe(true);
    expect(withInlineObjects({ ...base, query: 'SELECT DISTINCT ?subject WHERE { ?subject ?p ?o. }' }, read)).toBeUndefined();
  });
});
