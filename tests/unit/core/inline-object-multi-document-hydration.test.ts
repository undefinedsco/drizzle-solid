import { describe, expect, it, vi } from 'vitest';
import { SelectQueryBuilder } from '../../../src/core/query-builders/select-query-builder';
import { object, podTable, string } from '../../../src/core/schema';

const namespace = { prefix: 'ex', uri: 'https://example.org/ns#' };

const records = podTable('InlineMultiDocumentRecord', {
  id: string('id').primaryKey(),
  title: string('title').predicate('https://schema.org/name'),
  metadata: object('metadata').predicate(`${namespace.uri}metadata`),
}, {
  type: `${namespace.uri}Record`,
  base: 'https://pod.example/data/records/',
  namespace,
  subjectTemplate: '{id}/index.ttl#this',
});

describe('inline object hydration across document resources', () => {
  it('hydrates inline children from each parent document, not only the first document source', async () => {
    const firstParent = 'https://pod.example/data/records/one/index.ttl#this';
    const secondParent = 'https://pod.example/data/records/two/index.ttl#this';
    const firstChild = 'https://pod.example/data/records/one/index.ttl#metadata-1';
    const secondChild = 'https://pod.example/data/records/two/index.ttl#metadata-1';
    const sources: string[] = [];

    const executeQueryWithSource = vi.fn(async (_query: unknown, source: string) => {
      sources.push(source);
      if (source === 'https://pod.example/data/records/one/index.ttl') {
        return [{
          parent: firstParent,
          linkPred: `${namespace.uri}metadata`,
          child: firstChild,
          pred: `${namespace.uri}roomId`,
          obj: '!one:example',
        }];
      }
      if (source === 'https://pod.example/data/records/two/index.ttl') {
        return [{
          parent: secondParent,
          linkPred: `${namespace.uri}metadata`,
          child: secondChild,
          pred: `${namespace.uri}roomId`,
          obj: '!two:example',
        }];
      }
      return [];
    });

    const session = {
      execute: vi.fn(async () => [
        {
          '@id': firstParent,
          subject: firstParent,
          id: 'one/index.ttl#this',
          title: 'One',
          metadata: firstChild,
        },
        {
          '@id': secondParent,
          subject: secondParent,
          id: 'two/index.ttl#this',
          title: 'Two',
          metadata: secondChild,
        },
      ]),
      executeSql: vi.fn(),
      select: vi.fn(),
      getDialect: () => ({
        getSPARQLExecutor: () => ({ executeQueryWithSource }),
        getPodUrl: () => 'https://pod.example/',
      }),
    } as any;

    const rows = await new SelectQueryBuilder(session).from(records).execute();

    expect(sources).toEqual([
      'https://pod.example/data/records/one/index.ttl',
      'https://pod.example/data/records/two/index.ttl',
    ]);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        '@id': firstParent,
        metadata: expect.objectContaining({ roomId: '!one:example' }),
      }),
      expect.objectContaining({
        '@id': secondParent,
        metadata: expect.objectContaining({ roomId: '!two:example' }),
      }),
    ]));
  });

  const setup = (count: number) => {
    const parents = Array.from({ length: count }, (_, index) => `https://pod.example/data/records/${index}/index.ttl#this`);
    let active = 0;
    let mostActive = 0;
    const executeQueryWithSource = vi.fn(async (_query: unknown, source: string) => {
      active += 1;
      mostActive = Math.max(mostActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return [{ parent: `${source}#this`, linkPred: `${namespace.uri}metadata`, child: `${source}#metadata-1`, pred: `${namespace.uri}roomId`, obj: source }];
    });
    const session = {
      execute: vi.fn(async () => parents.map((parent, index) => ({
        '@id': parent, subject: parent, id: `${index}/index.ttl#this`, title: `T${index}`, metadata: parent.replace('#this', '#metadata-1'),
      }))),
      executeSql: vi.fn(),
      select: vi.fn(),
      getDialect: () => ({ getSPARQLExecutor: () => ({ executeQueryWithSource }), getPodUrl: () => 'https://pod.example/' }),
    } as any;
    return { session, executeQueryWithSource, mostActive: () => mostActive };
  };

  it('reads no document again when no inline object is selected', async () => {
    const { session, executeQueryWithSource } = setup(3);

    const rows = await new SelectQueryBuilder(session, { name: records.title }).from(records).execute();

    expect(rows).toEqual([{ name: 'T0' }, { name: 'T1' }, { name: 'T2' }]);
    expect(executeQueryWithSource).not.toHaveBeenCalled();
  });

  it('still hydrates an inline object that is selected, also under another name', async () => {
    const { session, executeQueryWithSource } = setup(2);

    const rows = await new SelectQueryBuilder(session, { info: records.metadata }).from(records).execute() as any[];

    expect(executeQueryWithSource).toHaveBeenCalledTimes(2);
    expect(rows.map((row) => row.info.roomId)).toEqual([
      'https://pod.example/data/records/0/index.ttl',
      'https://pod.example/data/records/1/index.ttl',
    ]);
  });

  it('reads documents at the same time, but not all of a large result at once', async () => {
    const { session, mostActive } = setup(20);

    const rows = await new SelectQueryBuilder(session).from(records).execute() as any[];

    expect(rows.map((row) => row.metadata.roomId)).toEqual(Array.from({ length: 20 }, (_, index) => `https://pod.example/data/records/${index}/index.ttl`));
    expect(mostActive()).toBe(8);
  });

  it('asks the endpoint once instead of reading documents, when the table has one', async () => {
    const { session, executeQueryWithSource } = setup(20);
    const endpoint = 'https://pod.example/data/-/sparql';
    const querySelectEndpoint = vi.fn(async (_endpoint: string, _query: { query: string }) => Array.from({ length: 20 }, (_, index) => {
      const source = `https://pod.example/data/records/${index}/index.ttl`;
      return { parent: `${source}#this`, linkPred: `${namespace.uri}metadata`, child: `${source}#metadata-1`, pred: `${namespace.uri}roomId`, obj: source };
    }));
    const dialect = { ...session.getDialect(), readsInlineObjectsFromEndpoint: () => true, resolveSelectEndpoint: () => endpoint, querySelectEndpoint };
    session.getDialect = () => dialect;

    const rows = await new SelectQueryBuilder(session).from(records).execute() as any[];

    expect(executeQueryWithSource).not.toHaveBeenCalled();
    expect(querySelectEndpoint).toHaveBeenCalledTimes(1);
    expect(querySelectEndpoint.mock.calls[0][0]).toBe(endpoint);
    expect(querySelectEndpoint.mock.calls[0][1].query).toContain('<https://pod.example/data/records/19/index.ttl#this>');
    expect(rows.map((row) => row.metadata.roomId)).toEqual(Array.from({ length: 20 }, (_, index) => `https://pod.example/data/records/${index}/index.ttl`));
  });
});
