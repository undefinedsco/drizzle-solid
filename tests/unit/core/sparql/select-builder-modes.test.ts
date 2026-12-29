/**
 * Tests for SelectBuilder handling exact-id tables and explicit custom predicates.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SelectBuilder } from '../../../../src/core/sparql/builder/select-builder';
import { podTable, string, id } from '../../../../src/core/schema';
import { UriResolverImpl } from '../../../../src/core/uri';

const ns = { prefix: 'schema', uri: 'https://schema.org/' };

describe('SelectBuilder mode handling', () => {
  let builder: SelectBuilder;
  let resolver: UriResolverImpl;

  beforeEach(() => {
    resolver = new UriResolverImpl('https://pod.example');
    builder = new SelectBuilder({ schema: 'https://schema.org/' }, resolver);
  });

  describe('file base exact-id mode', () => {
    const fragmentTable = podTable('tags', {
      id: id(),
      name: string('name').predicate('https://schema.org/name'),
    }, {
      base: '/data/tags.ttl',
      type: 'https://schema.org/Tag',
      namespace: ns,
    });

    it('should NOT generate BIND STRAFTER - id extracted in JS', () => {
      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
      };

      const result = builder.convertSelect(ast, fragmentTable);

      // id extraction unified in JS, no STRAFTER in SPARQL
      expect(result.query).not.toContain('STRAFTER');
      expect(result.query).toContain('?subject');
    });
  });

  describe('container base exact-id mode', () => {
    const documentTable = podTable('users', {
      id: id(),
      name: string('name').predicate('https://schema.org/name'),
    }, {
      base: '/data/users/',
      type: 'https://schema.org/Person',
      namespace: ns,
    });

    it('should NOT generate BIND STRAFTER for id in document mode', () => {
      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
      };

      const result = builder.convertSelect(ast, documentTable);

      // id is extracted in JS, not via SPARQL STRAFTER
      expect(result.query).not.toContain('STRAFTER');
    });

    it('should still select subject in document mode', () => {
      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
      };

      const result = builder.convertSelect(ast, documentTable);

      expect(result.query).toContain('?subject');
    });
  });

  describe('custom predicate id', () => {
    const customIdTable = podTable('items', {
      id: string('id').primaryKey().predicate('https://schema.org/identifier'),
      name: string('name').predicate('https://schema.org/name'),
    }, {
      base: '/data/items.ttl',
      type: 'https://schema.org/Thing',
      namespace: ns,
    });

    it('should generate triple pattern for id with custom predicate', () => {
      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
      };

      const result = builder.convertSelect(ast, customIdTable);

      // Custom predicate: id is queried as a regular property
      expect(result.query).toContain('schema:identifier');
      expect(result.query).not.toContain('STRAFTER');
    });
  });

  describe('WHERE clause with id', () => {
    it('should convert @id column to full URI in WHERE for a file base', () => {
      const fragmentTable = podTable('tags', {
        id: id(),
        name: string('name').predicate('https://schema.org/name'),
      }, {
        base: '/data/tags.ttl',
        type: 'https://schema.org/Tag',
        namespace: ns,
      });

      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
        where: {
          type: 'binary_expr',
          operator: '=',
          left: { name: 'id' },
          right: 'tag-1',
        },
      };

      const result = builder.convertSelect(ast, fragmentTable);

      // Should compare ?subject with full URI, not ?id with "tag-1"
      expect(result.query).toContain('?subject');
      expect(result.query).toContain('https://pod.example/data/tags.ttl/tag-1');
      expect(result.query).not.toContain('?id');
    });

    it('should convert @id column to full URI in WHERE for a container base', () => {
      const documentTable = podTable('users', {
        id: id(),
        name: string('name').predicate('https://schema.org/name'),
      }, {
        base: '/data/users/',
        type: 'https://schema.org/Person',
        namespace: ns,
      });

      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
        where: {
          type: 'binary_expr',
          operator: '=',
          left: { name: 'id' },
          right: 'alice',
        },
      };

      const result = builder.convertSelect(ast, documentTable);

      // Should compare ?subject with full URI
      expect(result.query).toContain('?subject');
      expect(result.query).toContain('https://pod.example/data/users/alice');
    });

    it('should use ?id variable for custom predicate id in WHERE', () => {
      const customIdTable = podTable('items', {
        id: string('id').primaryKey().predicate('https://schema.org/identifier'),
        name: string('name').predicate('https://schema.org/name'),
      }, {
        base: '/data/items.ttl',
        type: 'https://schema.org/Thing',
        namespace: ns,
      });

      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
        where: {
          type: 'binary_expr',
          operator: '=',
          left: { name: 'id' },
          right: 'item-123',
        },
      };

      const result = builder.convertSelect(ast, customIdTable);

      // Custom predicate: use ?id variable with literal value
      expect(result.query).toContain('?id');
      expect(result.query).toContain('"item-123"');
    });

    it('should handle IN clause with @id column', () => {
      const fragmentTable = podTable('tags', {
        id: id(),
        name: string('name').predicate('https://schema.org/name'),
      }, {
        base: '/data/tags.ttl',
        type: 'https://schema.org/Tag',
        namespace: ns,
      });

      const ast = {
        type: 'select',
        columns: [{ name: 'id' }, { name: 'name' }],
        where: {
          type: 'binary_expr',
          operator: 'IN',
          left: { name: 'id' },
          right: ['tag-1', 'tag-2'],
        },
      };

      const result = builder.convertSelect(ast, fragmentTable);

      // Should convert all values to full URIs via VALUES
      expect(result.query).toContain('VALUES ?subject');
      expect(result.query).toContain('https://pod.example/data/tags.ttl/tag-1');
      expect(result.query).toContain('https://pod.example/data/tags.ttl/tag-2');
    });
  });

  describe('ORDER BY virtual @id column handling', () => {
    const messagesTable = podTable('messages', {
      id: id(),
      createdAt: string('createdAt').predicate('https://schema.org/dateCreated'),
    }, {
      base: '/data/messages/',
      type: 'https://schema.org/Message',
      namespace: ns,
    });

    it('maps virtual @id to bound ?subject in convertSelect ORDER BY', () => {
      const result = builder.convertSelect({
        type: 'select',
        select: { id: 'id', createdAt: 'createdAt' },
        orderBy: [
          { column: 'createdAt', direction: 'desc' },
          { column: 'id', direction: 'asc' },
        ],
      }, messagesTable);

      expect(result.query).toMatch(/ORDER BY\s+DESC\s*\(\?createdAt\)\s+\(\?subject\)/);
      expect(result.query).not.toMatch(/ORDER BY.*\?id\b/);
    });

    it('maps virtual @id to bound ?subject in convertSimpleSelect ORDER BY', () => {
      const result = builder.convertSimpleSelect({
        table: messagesTable,
        orderBy: [
          { column: 'createdAt', direction: 'desc' },
          { column: 'id', direction: 'asc' },
        ],
      });

      expect(result.query).toMatch(/ORDER BY\s+DESC\s*\(\?createdAt\)\s+\(\?subject\)/);
      expect(result.query).not.toMatch(/ORDER BY.*\?id\b/);
    });

    it('maps custom-named @id columns and literal @id to ?subject in ORDER BY', () => {
      const customNameTable = podTable('items', {
        identifier: id('identifier'),
        name: string('name').predicate('https://schema.org/name'),
      }, {
        base: '/data/items/',
        type: 'https://schema.org/Thing',
        namespace: ns,
      });

      const byCustomName = builder.convertSimpleSelect({
        table: customNameTable,
        orderBy: [{ column: 'identifier', direction: 'asc' }],
      });
      expect(byCustomName.query).toMatch(/ORDER BY\s+\(\?subject\)/);
      expect(byCustomName.query).not.toMatch(/ORDER BY.*\?identifier\b/);

      const byAtId = builder.convertSimpleSelect({
        table: messagesTable,
        orderBy: [{ column: '@id', direction: 'desc' }],
      });
      expect(byAtId.query).toMatch(/ORDER BY\s+DESC\s*\(\?subject\)/);
      expect(byAtId.query).not.toContain('?@id');
    });

    it('preserves real custom-predicate id columns in ORDER BY', () => {
      const customPredTable = podTable('records', {
        id: string('id').primaryKey().predicate('https://schema.org/identifier'),
        createdAt: string('createdAt').predicate('https://schema.org/dateCreated'),
      }, {
        base: '/data/records/',
        type: 'https://schema.org/Thing',
        namespace: ns,
      });

      const result = builder.convertSimpleSelect({
        table: customPredTable,
        orderBy: [
          { column: 'createdAt', direction: 'desc' },
          { column: 'id', direction: 'asc' },
        ],
      });

      expect(result.query).toMatch(/ORDER BY\s+DESC\s*\(\?createdAt\)\s+\(\?id\)/);
    });
  });
});
