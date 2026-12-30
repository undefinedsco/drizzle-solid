import { describe, expect, it } from 'vitest';
import { Parser } from 'sparqljs';
import { podTable, id, string, uri } from '../../../../src/core/schema';
import { UriResolverImpl } from '../../../../src/core/uri';
import { UpdateBuilder } from '../../../../src/core/sparql/builder/update-builder';

const table = podTable('fixture', {
  id: id('id').default('{key}'),
  scalar: string('scalar').predicate('https://example.test/default'),
  choices: string('choices').array().predicate('https://example.test/choice'),
  links: uri('links').array().predicate('https://example.test/link'),
}, { base: '/fixtures/', type: 'https://example.test/Fixture' });

describe('INSERT array columns', () => {
  it.each([[], ['astra'], ['astra', 'terra'], ['quote"', 'back\\slash', 'line\nbreak']])(
    'emits one RDF term per value: %j', (...choices: string[]) => {
      const builder = new UpdateBuilder({}, new UriResolverImpl('https://pod.example/'));
      const result = builder.convertInsert([{ id: 'one.ttl#row', scalar: 'astra', choices,
        links: ['https://example.test/one', 'https://example.test/two'] }], table);
      const parsed: any = new Parser().parse(result.query);
      const triples = parsed.updates.flatMap((update: any) => update.insert.flatMap((graph: any) =>
        graph.triples ?? graph.patterns.flatMap((pattern: any) => pattern.triples)));
      const terms = (predicate: string) => triples.filter((triple: any) => triple.predicate.value === predicate)
        .map((triple: any) => [triple.object.termType, triple.object.value]);
      expect(terms('https://example.test/choice')).toEqual(choices.map(value => ['Literal', value]));
      expect(terms('https://example.test/default')).toEqual([['Literal', 'astra']]);
      expect(terms('https://example.test/link')).toEqual([
        ['NamedNode', 'https://example.test/one'], ['NamedNode', 'https://example.test/two'],
      ]);
    },
  );
});
