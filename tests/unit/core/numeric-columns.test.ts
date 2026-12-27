import { describe, expect, it } from 'vitest';
import {
  alias,
  bigint,
  decimal,
  double,
  float,
  int,
  integer,
  mediumint,
  numeric,
  podTable,
  real,
  serial,
  smallint,
  solidSchema,
  string,
  tinyint,
  createInsertSchema,
  createTableSchema,
  createUpdateSchema,
  DrizzleShapeManager,
  rdfTypeToTypeScript,
  XSD,
} from '../../../src';
import {
  formatDecimalLiteral,
  PodArrayColumn,
  PodIntegerColumn,
  PodNumberColumn,
} from '../../../src/core/schema';
import { TripleBuilderImpl } from '../../../src/core/triple/builder';
import { ArrayHandler, DefaultHandler } from '../../../src/core/triple/handlers';
import { buildLiteralTerm, formatValue } from '../../../src/core/sparql/helpers';
import { UpdateBuilder } from '../../../src/core/sparql/builder/update-builder';
import { generateShape } from '../../../src/core/shape/generator';
import { validate as validateShape } from '../../../src/core/shape/validator';
import { PodDatabase } from '../../../src/core/pod-database';
import { ComunicaSPARQLExecutor } from '../../../src/core/sparql-executor';
import { readThing } from '../../../src/utils/thing-operations';
import { eq, gt, lt } from '../../../src/core/query-conditions';
import { ExpressionBuilder } from '../../../src/core/sparql/builder/expression-builder';

const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';
const XSD_DECIMAL = `${XSD_NS}decimal`;
const XSD_DOUBLE = `${XSD_NS}double`;
const XSD_FLOAT = `${XSD_NS}float`;
const XSD_INTEGER = `${XSD_NS}integer`;

const FLOATING_BUILDERS = [
  ['real', real],
  ['float', float],
  ['double', double],
  ['decimal', decimal],
  ['numeric', numeric],
] as const;

const SAMPLE_NUMBERS: Array<[number, string]> = [
  [0.94, '0.94'],
  [0, '0'],
  [-0, '0'],
  [1, '1'],
  [1.0, '1'],
  [-0.5, '-0.5'],
  [1e-5, '0.00001'],
  [1e-7, '0.0000001'],
  [-1.25e-7, '-0.000000125'],
];

describe('Numeric column types (real/float/double/decimal/numeric)', () => {
  const metricsTable = podTable('metrics', {
    id: string('id').primaryKey(),
    realVal: real('realVal').predicate('https://example.org/realVal'),
    floatVal: float('floatVal').predicate('https://example.org/floatVal'),
    doubleVal: double('doubleVal').predicate('https://example.org/doubleVal'),
    decimalVal: decimal('decimalVal').predicate('https://example.org/decimalVal'),
    numericVal: numeric('numericVal').predicate('https://example.org/numericVal'),
    intVal: integer('intVal').predicate('https://example.org/intVal'),
    scores: real('scores').predicate('https://example.org/scores').array(),
  }, {
    base: 'https://pod.example/metrics/',
    type: 'https://example.org/Metric',
  });

  describe('formatDecimalLiteral', () => {
    it('formats valid numbers into xsd:decimal lexical forms without exponents', () => {
      for (const [input, expected] of SAMPLE_NUMBERS) {
        expect(formatDecimalLiteral(input)).toBe(expected);
      }
      expect(formatDecimalLiteral(1.5e21)).toBe('1500000000000000000000');
      expect(formatDecimalLiteral('0.94')).toBe('0.94');
    });

    it('rejects non-finite and non-numeric inputs', () => {
      for (const invalid of [NaN, Infinity, -Infinity, '', '   ', 'abc', true, false, null, undefined, {}]) {
        expect(() => formatDecimalLiteral(invalid)).toThrow();
      }
    });
  });

  describe('schema builders, SolidSchema, PodTable, and alias', () => {
    it.each(FLOATING_BUILDERS)('%s() creates number column mapping to xsd:decimal', (name, factory) => {
      const builder = factory(name);
      expect(builder.dataType).toBe('number');

      const schema = solidSchema({
        id: string('id').primaryKey(),
        value: factory('value').predicate('https://example.org/value'),
      }, {
        type: 'https://example.org/Sample',
      });
      expect(schema.columns.value).toBeInstanceOf(PodNumberColumn);
      expect(schema.columns.value.dataType).toBe('number');

      const table = schema.table(`${name}_samples`, { base: `https://pod.example/${name}/` });
      expect(table.columns.value).toBeInstanceOf(PodNumberColumn);
      expect(table.getMapping().columns.value.datatype).toBe(XSD_DECIMAL);

      const aliased = alias(table, `${name}_alias`);
      expect(aliased.columns.value).toBeInstanceOf(PodNumberColumn);
      expect(aliased.columns.value.dataType).toBe('number');
    });

    it('keeps integer column builders mapped to integer / xsd:integer', () => {
      for (const factory of [int, integer, bigint, smallint, tinyint, mediumint, serial]) {
        expect(factory('count').dataType).toBe('integer');
      }
      expect(metricsTable.columns.intVal).toBeInstanceOf(PodIntegerColumn);
      expect(metricsTable.getMapping().columns.intVal.datatype).toBe(XSD_INTEGER);
    });
  });

  describe('TripleBuilderImpl and DefaultHandler round-trip', () => {
    const tripleBuilder = new TripleBuilderImpl();
    const defaultHandler = new DefaultHandler();

    it.each([
      ['realVal', metricsTable.columns.realVal],
      ['floatVal', metricsTable.columns.floatVal],
      ['doubleVal', metricsTable.columns.doubleVal],
      ['decimalVal', metricsTable.columns.decimalVal],
      ['numericVal', metricsTable.columns.numericVal],
    ])('round-trips %s values via xsd:decimal without truncation', (_name, column) => {
      expect(defaultHandler.canHandle(column)).toBe(true);

      for (const [input, lexical] of SAMPLE_NUMBERS) {
        const expectedNumber = Object.is(input, -0) ? 0 : input;
        const insert = tripleBuilder.buildInsert(
          'https://pod.example/metrics/m1',
          column,
          input,
          metricsTable,
        );
        expect(insert.triples).toHaveLength(1);
        const term = insert.triples[0].object;
        expect(term.termType).toBe('Literal');
        expect(term.value).toBe(lexical);
        expect(term.datatype?.value).toBe(XSD_DECIMAL);

        expect(tripleBuilder.formatValue(input, column)).toBe(`"${lexical}"^^<${XSD_DECIMAL}>`);
        expect(defaultHandler.parseValue(term, column)).toBe(expectedNumber);

        for (const dt of [XSD_DECIMAL, XSD_DOUBLE, XSD_FLOAT]) {
          expect(defaultHandler.parseValue({
            termType: 'Literal',
            value: lexical,
            datatype: { termType: 'NamedNode', value: dt },
          }, column)).toBe(expectedNumber);
        }
      }
    });

    it('infers #decimal, #double, and #float on generic columns', () => {
      const nameCol = string('raw');
      for (const dt of [XSD_DECIMAL, XSD_DOUBLE, XSD_FLOAT]) {
        expect(defaultHandler.parseValue({
          termType: 'Literal',
          value: '0.94',
          datatype: { termType: 'NamedNode', value: dt },
        }, nameCol)).toBe(0.94);
      }
      expect(defaultHandler.parseValue({
        termType: 'Literal',
        value: '42',
        datatype: { termType: 'NamedNode', value: XSD_INTEGER },
      }, nameCol)).toBe(42);
    });

    it('preserves integer semantics for integer() columns', () => {
      const column = metricsTable.columns.intVal;
      const insert = tripleBuilder.buildInsert(
        'https://pod.example/metrics/m1',
        column,
        42,
        metricsTable,
      );
      expect(insert.triples[0].object.value).toBe('42');
      expect(insert.triples[0].object.datatype?.value).toBe(XSD_INTEGER);
      expect(defaultHandler.parseValue(insert.triples[0].object, column)).toBe(42);
      expect(defaultHandler.parseValue({
        termType: 'Literal',
        value: '0.94',
        datatype: { termType: 'NamedNode', value: XSD_INTEGER },
      }, column)).toBe(0);
    });
  });

  describe('ColumnBuilder, PodColumnBase, and ArrayHandler', () => {
    it.each(FLOATING_BUILDERS)('%s builder formats as xsd:decimal and parses float datatypes', (name, factory) => {
      const builder = factory(name);
      expect(builder.formatValue(0.94)).toBe(`"0.94"^^<${XSD_DECIMAL}>`);
      expect(builder.formatValue(1)).toBe(`"1"^^<${XSD_DECIMAL}>`);
      expect(builder.formatValue(1e-7)).toBe(`"0.0000001"^^<${XSD_DECIMAL}>`);
      expect(() => builder.formatValue(NaN)).toThrow();
      expect(() => builder.formatValue(Infinity)).toThrow();

      for (const dt of [XSD_DECIMAL, XSD_DOUBLE, XSD_FLOAT]) {
        expect(builder.parseValue('0.94', dt)).toBe(0.94);
      }
      expect(builder.parseValue('42', XSD_INTEGER)).toBe(42);
    });

    it('formats PodNumberColumn and PodIntegerColumn values appropriately', () => {
      expect(metricsTable.columns.realVal.formatValue(0.94)).toBe(`"0.94"^^<${XSD_DECIMAL}>`);
      expect(metricsTable.columns.realVal.formatValue(-0.5)).toBe(`"-0.5"^^<${XSD_DECIMAL}>`);
      expect(metricsTable.columns.intVal.formatValue(7)).toBe(`"7"^^<${XSD_INTEGER}>`);
    });

    it('round-trips number array columns via ArrayHandler', () => {
      const handler = new ArrayHandler();
      const values = [0.94, 0, 1, -0.5, 1e-7];

      for (const col of [metricsTable.columns.scores, new PodArrayColumn('scores', 'number')]) {
        const terms = handler.formatValue(values, col);
        expect(terms.map(t => t.datatype?.value)).toEqual(values.map(() => XSD_DECIMAL));
        expect(terms.map(t => t.value)).toEqual(['0.94', '0', '1', '-0.5', '0.0000001']);
        expect(terms.map(t => handler.parseValue(t, col))).toEqual(values);
      }

      const rawCol = new PodArrayColumn('raw', 'string');
      expect(handler.parseValue({
        termType: 'Literal',
        value: '0.94',
        datatype: { termType: 'NamedNode', value: XSD_FLOAT },
      }, rawCol)).toBe(0.94);
    });
  });

  describe('SPARQL helpers, UpdateBuilder, and ExpressionBuilder', () => {
    it('formats number column values (including integers and numeric strings) as xsd:decimal', () => {
      expect(formatValue(0.94, metricsTable.columns.realVal)).toBe(`"0.94"^^<${XSD_DECIMAL}>`);
      expect(formatValue(1, metricsTable.columns.decimalVal)).toBe(`"1"^^<${XSD_DECIMAL}>`);
      expect(formatValue(0, metricsTable.columns.floatVal)).toBe(`"0"^^<${XSD_DECIMAL}>`);
      expect(formatValue('0.94', metricsTable.columns.numericVal)).toBe(`"0.94"^^<${XSD_DECIMAL}>`);
      expect(formatValue([0.94, 1], metricsTable.columns.scores)).toEqual([
        `"0.94"^^<${XSD_DECIMAL}>`,
        `"1"^^<${XSD_DECIMAL}>`,
      ]);
      expect(formatValue(1, metricsTable.columns.intVal)).toBe('1');
      expect(buildLiteralTerm(1e-7)).toEqual({
        termType: 'Literal',
        value: '0.0000001',
        datatype: { termType: 'NamedNode', value: XSD_DECIMAL },
      });
    });

    it('emits xsd:decimal literals in UpdateBuilder.convertInsert and filter expressions', () => {
      const updateBuilder = new UpdateBuilder();
      const sparqlQuery = updateBuilder.convertInsert([{
        id: 'm1',
        realVal: 0.94,
        floatVal: -0.5,
        doubleVal: 1e-7,
        decimalVal: 1,
        numericVal: 0,
        intVal: 42,
      }], metricsTable);

      expect(sparqlQuery.query).toContain('"0.94"^^<http://www.w3.org/2001/XMLSchema#decimal>');
      expect(sparqlQuery.query).toContain('"-0.5"^^<http://www.w3.org/2001/XMLSchema#decimal>');
      expect(sparqlQuery.query).toContain('"0.0000001"^^<http://www.w3.org/2001/XMLSchema#decimal>');
      expect(sparqlQuery.query).toContain('"1"^^<http://www.w3.org/2001/XMLSchema#decimal>');
      expect(sparqlQuery.query).toContain('"0"^^<http://www.w3.org/2001/XMLSchema#decimal>');

      const exprBuilder = new ExpressionBuilder();
      const expr = exprBuilder.buildWhereClause(
        eq(metricsTable.columns.realVal, 0.94),
        metricsTable,
      );
      expect(expr).toContain(`"0.94"^^<${XSD_DECIMAL}>`);
      expect(exprBuilder.buildWhereClause(gt(metricsTable.columns.floatVal, -0.5), metricsTable))
        .toContain(`"-0.5"^^<${XSD_DECIMAL}>`);
      expect(exprBuilder.buildWhereClause(lt(metricsTable.columns.decimalVal, 1), metricsTable))
        .toContain(`"1"^^<${XSD_DECIMAL}>`);
    });
  });

  describe('Term decoders (PodDatabase, SPARQLExecutor, thing-operations)', () => {
    it('decodes xsd:decimal, xsd:double, and xsd:float without truncating', async () => {
      const convertRdfTerm = (PodDatabase.prototype as any).convertRdfTermToValue;
      const convertComunica = (ComunicaSPARQLExecutor.prototype as any).convertComunicaTerm;

      for (const dt of [XSD_DECIMAL, XSD_DOUBLE, XSD_FLOAT]) {
        const term = { termType: 'Literal', value: '0.94', datatype: { termType: 'NamedNode', value: dt } };
        expect(convertRdfTerm(term)).toBe(0.94);
        expect(convertComunica(term)).toBe(0.94);
      }

      const intTerm = { termType: 'Literal', value: '42', datatype: { termType: 'NamedNode', value: XSD_INTEGER } };
      expect(convertRdfTerm(intTerm)).toBe(42);
      expect(convertComunica(intTerm)).toBe(42);

      const mockFetch = async () => new Response(
        [
          '<https://pod.example/m1> <https://example.org/dec> "0.94"^^<http://www.w3.org/2001/XMLSchema#decimal> .',
          '<https://pod.example/m1> <https://example.org/dbl> "-0.5"^^<http://www.w3.org/2001/XMLSchema#double> .',
          '<https://pod.example/m1> <https://example.org/flt> "0.00001"^^<http://www.w3.org/2001/XMLSchema#float> .',
          '<https://pod.example/m1> <https://example.org/int> "42"^^<http://www.w3.org/2001/XMLSchema#integer> .',
        ].join('\n'),
        { status: 200, headers: { 'Content-Type': 'text/turtle' } },
      );

      const thing = await readThing('https://pod.example/m1', 'https://pod.example/m1', mockFetch as typeof fetch);
      expect(thing).not.toBeNull();
      expect(thing!.dec).toBe(0.94);
      expect(thing!.dbl).toBe(-0.5);
      expect(thing!.flt).toBe(1e-5);
      expect(thing!.int).toBe(42);
    });
  });

  describe('Zod, SHACL Shape, and RDF schema integration', () => {
    it('allows floats in Zod schemas for number columns while keeping integer strict', () => {
      const sample = {
        id: 'm1',
        realVal: 0.94,
        floatVal: -0.5,
        doubleVal: 1e-7,
        decimalVal: 1.0,
        numericVal: 0,
        intVal: 42,
      };

      expect(createTableSchema(metricsTable).safeParse(sample).success).toBe(true);
      expect(createInsertSchema(metricsTable).safeParse(sample).success).toBe(true);
      expect(createUpdateSchema(metricsTable).safeParse({ realVal: 0.94 }).success).toBe(true);
      expect(createTableSchema(metricsTable).safeParse({ ...sample, intVal: 0.94 }).success).toBe(false);
    });

    it('maps number columns to xsd:decimal in ShapeManager and shape generator, and supports xsd:float', () => {
      const manager = new DrizzleShapeManager('https://pod.example/');
      const shape = manager.generateShape(metricsTable);
      const realProp = shape.properties.find(p => p.name === 'realVal');
      const intProp = shape.properties.find(p => p.name === 'intVal');
      expect(realProp?.datatype).toBe(XSD.DECIMAL);
      expect(intProp?.datatype).toBe(XSD.INTEGER);

      const generated = generateShape(metricsTable);
      expect(generated.properties.find(p => p.name === 'decimalVal')?.datatype).toBe(XSD.DECIMAL);
      expect(generated.properties.find(p => p.name === 'intVal')?.datatype).toBe(XSD.INTEGER);

      const floatShape = {
        uri: 'https://pod.example/shapes/FloatShape#FloatShape',
        targetClass: 'https://example.org/Metric',
        properties: [
          { path: 'https://example.org/dec', name: 'dec', datatype: XSD.DECIMAL, maxCount: 1 },
          { path: 'https://example.org/dbl', name: 'dbl', datatype: XSD.DOUBLE, maxCount: 1 },
          { path: 'https://example.org/flt', name: 'flt', datatype: XSD.FLOAT, maxCount: 1 },
        ],
      };

      const roundTripped = manager.shapeToTable(floatShape, 'https://pod.example/metrics/').table;
      expect(roundTripped.columns.dec).toBeInstanceOf(PodNumberColumn);
      expect(roundTripped.columns.dbl).toBeInstanceOf(PodNumberColumn);
      expect(roundTripped.columns.flt).toBeInstanceOf(PodNumberColumn);

      expect(manager.validate({ dec: 0.94, dbl: -0.5, flt: '1e-7' }, floatShape).valid).toBe(true);
      expect(validateShape({ dec: 0.94, dbl: -0.5, flt: 1e-7 }, floatShape).valid).toBe(true);
      expect(validateShape({ dec: NaN }, floatShape).valid).toBe(false);
      expect(validateShape({ flt: Infinity }, floatShape).valid).toBe(false);

      expect(rdfTypeToTypeScript(XSD.DOUBLE)).toBe('number');
      expect(rdfTypeToTypeScript(XSD.FLOAT)).toBe('number');
      expect(rdfTypeToTypeScript('xsd:double')).toBe('number');
      expect(rdfTypeToTypeScript('xsd:float')).toBe('number');
    });
  });
});
