import { describe, expect, it, vi } from 'vitest';
import { SelectQueryBuilder } from '../../../src/core/query-builders/select-query-builder';
import { PodColumnBase, PodJsonColumn, PodStringColumn } from '../../../src/core/schema/columns';
import { PodTable } from '../../../src/core/schema/pod-table';

/** A server that requires this library and a schema package that imports it each load their own copy. */
async function schemaFromAnotherCopy() {
  vi.resetModules();
  const other = await import('../../../src/core/schema');
  const columns = await import('../../../src/core/schema/columns');
  expect(columns.PodColumnBase).not.toBe(PodColumnBase);
  return other.podTable('TwoCopies', {
    id: other.string('id').primaryKey(),
    title: other.string('title').predicate('https://schema.org/name'),
  }, { type: 'https://example.org/ns#Record', base: 'https://pod.example/data/records.ttl' });
}

describe('a schema made by another copy of the library', () => {
  it('knows its tables and columns by what they are', async () => {
    const table = await schemaFromAnotherCopy() as any;
    expect(table instanceof PodTable).toBe(true);
    expect(Object.create(table) instanceof PodTable).toBe(true);
    expect(table.title instanceof PodColumnBase).toBe(true);
    expect(table instanceof PodColumnBase).toBe(false);
    for (const value of [null, undefined, 'title', {}, Object.create(null), { name: 'title' }]) {
      expect((value as any) instanceof PodColumnBase).toBe(false);
    }
    const own = new PodStringColumn('title', 'string');
    expect(own instanceof PodStringColumn).toBe(true);
    expect((own as any) instanceof PodJsonColumn).toBe(false);
  });

  it('selects named columns of it', async () => {
    const table = await schemaFromAnotherCopy() as any;
    const subject = 'https://pod.example/data/records.ttl#one';
    const session = {
      execute: vi.fn(async () => [{ '@id': subject, subject, id: 'one', title: 'One' }]),
      executeSql: vi.fn(), select: vi.fn(),
      getDialect: () => ({ getPodUrl: () => 'https://pod.example/' }),
    } as any;
    const rows = await new SelectQueryBuilder(session, { id: table.id, title: table.title }).from(table).execute();
    expect(rows).toEqual([expect.objectContaining({ id: 'one', title: 'One' })]);
  });
});
