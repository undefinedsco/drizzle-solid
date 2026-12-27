import { describe, expect, it, vi } from 'vitest';
import { LdpExecutor } from '@src/core/execution/ldp-executor';
import { PodDatabase } from '@src/core/pod-database';
import { boolean, id, object, podTable, string, timestamp } from '@src/core/schema';
import { UriResolverImpl } from '@src/core/uri';
import { drizzle } from '@src/driver';

const FOAF_AGENT = 'http://xmlns.com/foaf/0.1/Agent';
const FOAF_NAME = 'http://xmlns.com/foaf/0.1/name';
const DCT_CREATED = 'http://purl.org/dc/terms/created';
const DCT_MODIFIED = 'http://purl.org/dc/terms/modified';
const UDFS = { prefix: 'udfs', uri: 'https://undefineds.co/ns#' };

const POD_BASE = 'https://pod.example/alice/';

const agentResource = podTable('agent', {
  id: id('id').default('{key}/'),
  name: string('name').predicate(FOAF_NAME).notNull(),
  provider: string('provider').predicate(`${UDFS.uri}provider`),
  enabled: boolean('enabled').predicate(`${UDFS.uri}enabled`).default(true),
  metadata: object('metadata').predicate(`${UDFS.uri}metadata`),
  createdAt: timestamp('createdAt').predicate(DCT_CREATED).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt').predicate(DCT_MODIFIED).notNull().defaultNow(),
}, {
  base: '/agents/',
  sparqlEndpoint: '/agents/-/sparql',
  type: FOAF_AGENT,
  namespace: UDFS,
});

const contactResource = podTable('contact', {
  id: id('id').default('{key}.ttl'),
  name: string('name').predicate(FOAF_NAME).notNull(),
  createdAt: timestamp('createdAt').predicate(DCT_CREATED).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt').predicate(DCT_MODIFIED).notNull().defaultNow(),
}, {
  base: '/.data/contacts/',
  sparqlEndpoint: '/.data/contacts/-/sparql',
  type: 'http://www.w3.org/2006/vcard/ns#Individual',
  namespace: UDFS,
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Simulated Community Solid Server (CSS) enforcing the exact Solid/CSS
 * container and `.meta` auxiliary resource rules:
 * - PATCH on any container URL (ending with `/`) -> 409 Conflict
 *   ("Not allowed to execute PATCH requests on containers.")
 * - PUT on an existing container URL -> 409 Conflict (or 412 when configured)
 * - PUT on a new container URL -> ignores request body, creates empty container + `.meta`
 * - PATCH on `{containerUrl}.meta` -> 409 if container missing; 409 if mutating
 *   server-managed predicates (`dcterms:modified`, `posix:mtime`, `posix:size`,
 *   `ldp:contains`, `ma:format`, `rdf:type pim:Storage`); otherwise 205
 * - DELETE on `{containerUrl}.meta` -> 409 Conflict
 * - DELETE on `{containerUrl}` -> 205 if empty, 409 if non-empty
 */
function createCssMockServer(options: {
  existingContainers?: string[];
  nonEmptyContainers?: string[];
  existingContainerPutStatus?: 409 | 412;
  containerGetOmitsCustomMeta?: boolean;
  metaGetStatus?: number;
  metaBodyByContainer?: Record<string, string>;
} = {}) {
  const containers = new Set<string>(options.existingContainers ?? []);
  const nonEmpty = new Set<string>(options.nonEmptyContainers ?? []);
  const metaBodies = new Map<string, string>(Object.entries(options.metaBodyByContainer ?? {}));
  const documents = new Map<string, string>();
  const requests: RecordedRequest[] = [];

  const normalizeHeaders = (raw?: HeadersInit): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!raw) return out;
    if (raw instanceof Headers) {
      raw.forEach((v, k) => { out[k.toLowerCase()] = v; });
      return out;
    }
    if (Array.isArray(raw)) {
      for (const [k, v] of raw) {
        out[k.toLowerCase()] = v;
      }
      return out;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) {
        out[k.toLowerCase()] = String(v);
      }
    }
    return out;
  };

  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    requests.push({ url, method, headers, body });

    const isMeta = url.endsWith('/.meta');
    const isContainer = !isMeta && url.endsWith('/');

    if (method === 'PATCH' && isContainer) {
      return new Response(
        JSON.stringify({
          name: 'ConflictHttpError',
          message: 'Not allowed to execute PATCH requests on containers.',
          statusCode: 409,
          errorCode: 'H409',
          details: {},
        }),
        { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (isContainer) {
      if (method === 'HEAD') {
        return new Response(null, { status: containers.has(url) ? 200 : 404 });
      }
      if (method === 'PUT') {
        if (containers.has(url)) {
          const status = options.existingContainerPutStatus ?? 409;
          return new Response(
            status === 409
              ? JSON.stringify({ name: 'ConflictHttpError', message: 'Existing containers cannot be updated via PUT.', statusCode: 409 })
              : 'Precondition Failed',
            { status, statusText: status === 409 ? 'Conflict' : 'Precondition Failed' },
          );
        }
        containers.add(url);
        // CSS ignores request body on container PUT and only records server-managed metadata.
        if (!metaBodies.has(url)) {
          metaBodies.set(url, `<${url}> a <http://www.w3.org/ns/ldp#BasicContainer>; <${DCT_MODIFIED}> "2026-12-27T15:51:27.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`);
        }
        return new Response(null, { status: 201, statusText: 'Created' });
      }
      if (method === 'GET') {
        if (!containers.has(url)) {
          return new Response(null, { status: 404, statusText: 'Not Found' });
        }
        const turtle = options.containerGetOmitsCustomMeta
          ? `<${url}> a <http://www.w3.org/ns/ldp#BasicContainer> .`
          : (metaBodies.get(url) ?? `<${url}> a <http://www.w3.org/ns/ldp#BasicContainer> .`);
        return new Response(turtle, { status: 200, headers: { 'Content-Type': 'text/turtle' } });
      }
      if (method === 'DELETE') {
        if (!containers.has(url)) {
          return new Response(null, { status: 404, statusText: 'Not Found' });
        }
        if (nonEmpty.has(url)) {
          return new Response(
            JSON.stringify({ name: 'ConflictHttpError', message: 'Can only delete empty containers.', statusCode: 409 }),
            { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
          );
        }
        containers.delete(url);
        metaBodies.delete(url);
        return new Response(null, { status: 205, statusText: 'Reset Content' });
      }
    }

    if (isMeta) {
      const subjectContainer = url.slice(0, -'.meta'.length);
      if (method === 'DELETE') {
        return new Response(
          JSON.stringify({ name: 'ConflictHttpError', message: 'Not allowed to delete metadata resources directly.', statusCode: 409 }),
          { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'GET') {
        if (options.metaGetStatus !== undefined) {
          return new Response(null, { status: options.metaGetStatus, statusText: `HTTP ${options.metaGetStatus}` });
        }
        if (!containers.has(subjectContainer)) {
          return new Response(null, { status: 404, statusText: 'Not Found' });
        }
        const turtle = metaBodies.get(subjectContainer) ?? '';
        return new Response(turtle, { status: 200, headers: { 'Content-Type': 'text/turtle' } });
      }
      if (method === 'PATCH') {
        if (!containers.has(subjectContainer)) {
          return new Response(
            JSON.stringify({ name: 'ConflictHttpError', message: 'Metadata resources can not be created directly.', statusCode: 409 }),
            { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Mirror CSS ImmutableMetadataPatcher: reject client writes to server-managed predicates on the container subject.
        const forbiddenPredicates = [
          DCT_MODIFIED,
          'http://www.w3.org/ns/posix/stat#mtime',
          'http://www.w3.org/ns/posix/stat#size',
          'http://www.w3.org/ns/ldp#contains',
          'http://www.w3.org/ns/ma-ont#format',
        ];
        for (const pred of forbiddenPredicates) {
          if (body.includes(`<${subjectContainer}> <${pred}>`)) {
            return new Response(
              JSON.stringify({
                name: 'ConflictHttpError',
                message: `Not allowed to edit metadata of the form "<${subjectContainer}> <${pred}> ?o.".`,
                statusCode: 409,
              }),
              { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        if (body.includes(`<${subjectContainer}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/ns/pim/space#Storage>`)) {
          return new Response(
            JSON.stringify({ name: 'ConflictHttpError', message: 'Not allowed to edit Storage type.', statusCode: 409 }),
            { status: 409, statusText: 'Conflict', headers: { 'Content-Type': 'application/json' } },
          );
        }
        const existing = metaBodies.get(subjectContainer) ?? '';
        const insertedMatch = body.match(/INSERT DATA\s*\{([\s\S]*?)\}/i);
        const inserted = insertedMatch ? insertedMatch[1].trim() : '';
        metaBodies.set(subjectContainer, [existing, inserted].filter(Boolean).join('\n'));
        return new Response(null, { status: 205, statusText: 'Reset Content' });
      }
    }

    // Ordinary document resource (e.g. .ttl)
    if (method === 'PATCH') {
      documents.set(url, body);
      return new Response(null, { status: 201, statusText: 'Created' });
    }
    if (method === 'PUT') {
      documents.set(url, body);
      return new Response(null, { status: 201, statusText: 'Created' });
    }
    if (method === 'HEAD') {
      return new Response(null, { status: documents.has(url) ? 200 : 404 });
    }

    return new Response(null, { status: 404, statusText: 'Not Found' });
  }) as unknown as typeof fetch;

  return { fetchFn, requests, containers, metaBodies, documents };
}

function createExecutor(
  fetchFn: typeof fetch,
  overrides: Partial<{
    queryBindings: ReturnType<typeof vi.fn>;
    queryContainer: ReturnType<typeof vi.fn>;
    invalidateHttpCache: ReturnType<typeof vi.fn>;
  }> = {},
) {
  const sparqlExecutor = {
    invalidateHttpCache: vi.fn().mockResolvedValue(undefined),
    queryBindings: vi.fn().mockResolvedValue([]),
    queryContainer: vi.fn().mockResolvedValue([]),
    ...overrides,
  };

  return {
    executor: new LdpExecutor(sparqlExecutor as any, fetchFn, new UriResolverImpl(POD_BASE)),
    sparqlExecutor,
  };
}

describe('Directory resource CRUD against CSS container/.meta contract', () => {
  const agentId = 'ha_example_1/';
  const agentContainerUrl = `${POD_BASE}agents/${agentId}`;
  const agentMetaUrl = `${agentContainerUrl}.meta`;

  it('inserts a directory resource via PUT {containerUrl} + PATCH {containerUrl}.meta and omits server-managed dcterms:modified', async () => {
    const css = createCssMockServer();
    const db = drizzle(
      {
        fetch: css.fetchFn,
        info: { webId: `${POD_BASE}profile/card#me`, isLoggedIn: true },
      } as any,
      { schema: { agent: agentResource }, podUrl: POD_BASE },
    );

    const now = new Date('2026-12-27T15:51:27.000Z');
    const results = await db.insert(agentResource).values({
      id: agentId,
      name: 'Codex',
      provider: 'host-harness',
      enabled: true,
      metadata: { source: 'host-harness', surfaceRole: 'worker' },
      createdAt: now,
      updatedAt: now,
    });

    // Must NEVER send PATCH directly to the container URL.
    expect(css.requests.some((req) => req.method === 'PATCH' && req.url === agentContainerUrl)).toBe(false);

    expect(css.requests).toHaveLength(2);
    expect(css.requests[0]).toMatchObject({
      method: 'PUT',
      url: agentContainerUrl,
      body: '',
    });
    expect(css.requests[0].headers['content-type']).toBe('text/turtle');
    expect(css.requests[0].headers['link']).toBe('<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"');
    expect(css.requests[0].headers['if-none-match']).toBe('*');

    expect(css.requests[1]).toMatchObject({
      method: 'PATCH',
      url: agentMetaUrl,
    });
    expect(css.requests[1].headers['content-type']).toBe('application/sparql-update');
    expect(css.requests[1].body).toContain(`<${agentContainerUrl}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${FOAF_AGENT}> .`);
    expect(css.requests[1].body).toContain(`<${agentContainerUrl}> <${FOAF_NAME}> "Codex" .`);
    expect(css.requests[1].body).toContain(`<${agentContainerUrl}> <${DCT_CREATED}>`);
    expect(css.requests[1].body).toContain(`<${agentContainerUrl}> <${UDFS.uri}metadata> <${agentContainerUrl}#metadata-1> .`);
    expect(css.requests[1].body).not.toContain(DCT_MODIFIED);

    expect(results).toEqual([
      expect.objectContaining({
        success: true,
        source: agentContainerUrl,
        status: 205,
        via: 'put+meta-patch',
      }),
    ]);
  });

  it('succeeds when inserting metadata into an already-existing container (CSS 409 or Solid 412 on PUT)', async () => {
    for (const status of [409, 412] as const) {
      const css = createCssMockServer({
        existingContainers: [agentContainerUrl],
        existingContainerPutStatus: status,
      });
      const { executor } = createExecutor(css.fetchFn);

      const results = await executor.executeInsert(
        [{ id: agentId, name: 'Codex', createdAt: new Date('2026-12-27T00:00:00.000Z'), updatedAt: new Date('2026-12-27T00:00:00.000Z') }],
        agentResource,
        `${POD_BASE}agents/`,
        { skipResourceExistenceCheck: true },
      );

      expect(css.requests.some((req) => req.method === 'PATCH' && req.url === agentContainerUrl)).toBe(false);
      expect(css.requests.map((req) => `${req.method} ${req.url}`)).toEqual([
        `PUT ${agentContainerUrl}`,
        `PATCH ${agentMetaUrl}`,
      ]);
      expect(results[0]).toMatchObject({ success: true, source: agentContainerUrl, status: 205, via: 'meta-patch' });
    }
  });

  it('uses parent container URL (not leaf container) for ensureContainerExists and repairContainerOnWriteFailure', async () => {
    const css = createCssMockServer();
    const ensureContainerExists = vi.fn().mockResolvedValue(undefined);
    const { executor } = createExecutor(css.fetchFn);

    await executor.executeInsert(
      [{ id: agentId, name: 'Codex' }],
      agentResource,
      `${POD_BASE}agents/`,
      {
        skipResourceExistenceCheck: false,
        ensureContainerExists,
      },
    );

    expect(ensureContainerExists).toHaveBeenCalledTimes(1);
    expect(ensureContainerExists).toHaveBeenCalledWith(`${POD_BASE}agents/`);
    expect(css.requests.map((req) => `${req.method} ${req.url}`)).toEqual([
      `HEAD ${agentContainerUrl}`,
      `PUT ${agentContainerUrl}`,
      `PATCH ${agentMetaUrl}`,
    ]);
  });

  it('repairs parent container when directory PUT returns 404', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 205 })) as unknown as typeof fetch;
    const repairContainer = vi.fn().mockResolvedValue(undefined);
    const { executor } = createExecutor(fetchFn);

    await executor.executeInsert(
      [{ id: agentId, name: 'Codex' }],
      agentResource,
      `${POD_BASE}agents/`,
      {
        skipResourceExistenceCheck: true,
        repairContainerOnWriteFailure: repairContainer,
      },
    );

    expect(repairContainer).toHaveBeenCalledTimes(1);
    expect(repairContainer).toHaveBeenCalledWith(`${POD_BASE}agents/`);
    expect(fetchFn).toHaveBeenNthCalledWith(1, agentContainerUrl, expect.objectContaining({ method: 'PUT' }));
    expect(fetchFn).toHaveBeenNthCalledWith(2, agentContainerUrl, expect.objectContaining({ method: 'PUT' }));
    expect(fetchFn).toHaveBeenNthCalledWith(3, agentMetaUrl, expect.objectContaining({ method: 'PATCH' }));
  });

  it('falls back to N3 Patch on .meta when server rejects SPARQL UPDATE with 415 or 405', async () => {
    for (const rejectStatus of [415, 405] as const) {
      const fetchFn = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(new Response(null, { status: rejectStatus }))
        .mockResolvedValueOnce(new Response(null, { status: 205 })) as unknown as typeof fetch;
      const { executor } = createExecutor(fetchFn);

      const results = await executor.executeInsert(
        [{ id: agentId, name: 'Codex' }],
        agentResource,
        `${POD_BASE}agents/`,
        { skipResourceExistenceCheck: true },
      );

      expect(fetchFn).toHaveBeenNthCalledWith(
        3,
        agentMetaUrl,
        expect.objectContaining({
          method: 'PATCH',
          headers: { 'Content-Type': 'text/n3' },
        }),
      );
      expect(results[0]).toMatchObject({ success: true, source: agentContainerUrl, status: 205, via: 'meta-n3' });
    }
  });

  it('throws when PUT creates the container but PATCH .meta fails with 403 or 500', async () => {
    for (const failStatus of [403, 500] as const) {
      const fetchFn = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(new Response('metadata write denied', { status: failStatus, statusText: 'Error' })) as unknown as typeof fetch;
      const { executor } = createExecutor(fetchFn);

      await expect(
        executor.executeInsert(
          [{ id: agentId, name: 'Codex' }],
          agentResource,
          `${POD_BASE}agents/`,
          { skipResourceExistenceCheck: true },
        ),
      ).rejects.toThrow(`Write failed for ${agentMetaUrl}: ${failStatus}`);
    }
  });

  it('updates a directory resource via PATCH {containerUrl}.meta and skips server-managed dcterms:modified', async () => {
    const css = createCssMockServer({ existingContainers: [agentContainerUrl] });
    const queryBindings = vi.fn().mockResolvedValue([
      {
        get: (key: string) => key === 'o' ? { termType: 'Literal', value: 'Old Codex' } : undefined,
      },
    ]);
    const { executor, sparqlExecutor } = createExecutor(css.fetchFn, { queryBindings });

    const results = await executor.executeUpdate(
      agentResource,
      { name: 'New Codex', updatedAt: new Date('2026-12-27T16:00:00.000Z') },
      [agentContainerUrl],
      `${POD_BASE}agents/`,
    );

    expect(queryBindings).toHaveBeenCalledWith(expect.stringContaining(FOAF_NAME), agentMetaUrl);
    expect(css.requests.some((req) => req.method === 'PATCH' && req.url === agentContainerUrl)).toBe(false);
    expect(css.requests).toHaveLength(1);
    expect(css.requests[0]).toMatchObject({
      method: 'PATCH',
      url: agentMetaUrl,
    });
    expect(css.requests[0].body).toContain('"Old Codex"');
    expect(css.requests[0].body).toContain('"New Codex"');
    expect(css.requests[0].body).not.toContain(DCT_MODIFIED);
    expect(sparqlExecutor.invalidateHttpCache).toHaveBeenCalledWith(agentMetaUrl);
    expect(sparqlExecutor.invalidateHttpCache).toHaveBeenCalledWith(agentContainerUrl);
    expect(results[0]).toMatchObject({ success: true, source: agentContainerUrl, status: 205 });
  });

  it('treats an update containing only server-managed metadata predicates as a safe no-op', async () => {
    const css = createCssMockServer({ existingContainers: [agentContainerUrl] });
    const { executor } = createExecutor(css.fetchFn);

    const results = await executor.executeUpdate(
      agentResource,
      { updatedAt: new Date('2026-12-27T16:00:00.000Z') },
      [agentContainerUrl],
      `${POD_BASE}agents/`,
    );

    expect(css.requests).toHaveLength(0);
    expect(results).toEqual([]);
  });

  it('deletes an empty directory resource via DELETE {containerUrl} without patching the container', async () => {
    const css = createCssMockServer({ existingContainers: [agentContainerUrl] });
    const { executor } = createExecutor(css.fetchFn);

    const results = await executor.executeDelete([agentContainerUrl], agentResource, `${POD_BASE}agents/`);

    expect(css.requests.some((req) => req.method === 'PATCH' && req.url === agentContainerUrl)).toBe(false);
    expect(css.requests).toHaveLength(1);
    expect(css.requests[0]).toMatchObject({ method: 'DELETE', url: agentContainerUrl });
    expect(css.containers.has(agentContainerUrl)).toBe(false);
    expect(results).toEqual([
      { success: true, source: agentContainerUrl, status: 205, via: 'delete' },
    ]);
  });

  it('falls back to patching client-writable triples in .meta when deleting a non-empty directory container (409)', async () => {
    const css = createCssMockServer({
      existingContainers: [agentContainerUrl],
      nonEmptyContainers: [agentContainerUrl],
    });
    const queryBindings = vi.fn().mockResolvedValue([
      {
        get: (key: string) => key === 'p'
          ? { termType: 'NamedNode', value: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' }
          : key === 'o'
            ? { termType: 'NamedNode', value: 'http://www.w3.org/ns/ldp#BasicContainer' }
            : undefined,
      },
      {
        get: (key: string) => key === 'p'
          ? { termType: 'NamedNode', value: DCT_MODIFIED }
          : key === 'o'
            ? { termType: 'Literal', value: '2026-12-27T15:51:27.000Z', datatype: { value: 'http://www.w3.org/2001/XMLSchema#dateTime' } }
            : undefined,
      },
      {
        get: (key: string) => key === 'p'
          ? { termType: 'NamedNode', value: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' }
          : key === 'o'
            ? { termType: 'NamedNode', value: FOAF_AGENT }
            : undefined,
      },
      {
        get: (key: string) => key === 'p'
          ? { termType: 'NamedNode', value: FOAF_NAME }
          : key === 'o'
            ? { termType: 'Literal', value: 'Codex' }
            : undefined,
      },
    ]);
    const { executor } = createExecutor(css.fetchFn, { queryBindings });

    const results = await executor.executeDelete([agentContainerUrl], agentResource, `${POD_BASE}agents/`);

    expect(css.requests.some((req) => req.method === 'PATCH' && req.url === agentContainerUrl)).toBe(false);
    expect(css.requests.map((req) => `${req.method} ${req.url}`)).toEqual([
      `DELETE ${agentContainerUrl}`,
      `PATCH ${agentMetaUrl}`,
    ]);
    expect(css.requests[1].body).toContain(FOAF_AGENT);
    expect(css.requests[1].body).toContain('"Codex"');
    expect(css.requests[1].body).not.toContain(DCT_MODIFIED);
    expect(css.requests[1].body).not.toContain('BasicContainer');
    expect(results[0]).toMatchObject({ success: true, source: agentContainerUrl, status: 205 });
  });

  it('findById reads directory metadata from container GET and falls back to .meta when container omits custom metadata', async () => {
    const turtleMeta = [
      `<${agentContainerUrl}> a <${FOAF_AGENT}> ;`,
      `  <${FOAF_NAME}> "Codex" ;`,
      `  <${DCT_CREATED}> "2026-12-27T15:51:27.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime> ;`,
      `  <${DCT_MODIFIED}> "2026-12-27T15:52:00.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`,
    ].join('\n');

    // Case 1: CSS serves metadata directly on GET container/
    const cssDirect = createCssMockServer({
      existingContainers: [agentContainerUrl],
      metaBodyByContainer: { [agentContainerUrl]: turtleMeta },
    });
    const dbDirect = new PodDatabase(
      {
        getAuthenticatedFetch: () => cssDirect.fetchFn,
        getResolver: () => ({
          resolveSubject: (_table: any, record: Record<string, unknown>) => `${POD_BASE}agents/${String(record.id)}`,
          parseId: (_table: any, iri: string) => iri.replace(`${POD_BASE}agents/`, ''),
        }),
      } as any,
      {} as any,
      { agent: agentResource },
    );

    const foundDirect = await dbDirect.findById(agentResource, agentId);
    expect(foundDirect).toMatchObject({
      id: agentId,
      '@id': agentContainerUrl,
      name: 'Codex',
    });
    expect(cssDirect.requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${agentContainerUrl}`]);

    // Case 2: Server omits custom metadata on container GET -> falls back to GET .meta
    const cssSeparate = createCssMockServer({
      existingContainers: [agentContainerUrl],
      containerGetOmitsCustomMeta: true,
      metaBodyByContainer: { [agentContainerUrl]: turtleMeta },
    });
    const dbSeparate = new PodDatabase(
      {
        getAuthenticatedFetch: () => cssSeparate.fetchFn,
        getResolver: () => ({
          resolveSubject: (_table: any, record: Record<string, unknown>) => `${POD_BASE}agents/${String(record.id)}`,
          parseId: (_table: any, iri: string) => iri.replace(`${POD_BASE}agents/`, ''),
        }),
      } as any,
      {} as any,
      { agent: agentResource },
    );

    const foundSeparate = await dbSeparate.findById(agentResource, agentId);
    expect(foundSeparate).toMatchObject({
      id: agentId,
      '@id': agentContainerUrl,
      name: 'Codex',
    });
    expect(cssSeparate.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${agentContainerUrl}`,
      `GET ${agentMetaUrl}`,
    ]);
  });

  it('findById returns null on container 404 without probing .meta or falling back to session.select', async () => {
    const cssMissing = createCssMockServer();
    const selectMock = vi.fn();
    const dbMissing = new PodDatabase(
      {
        getAuthenticatedFetch: () => cssMissing.fetchFn,
        getResolver: () => ({
          resolveSubject: (_table: any, record: Record<string, unknown>) => `${POD_BASE}agents/${String(record.id)}`,
          parseId: (_table: any, iri: string) => iri.replace(`${POD_BASE}agents/`, ''),
        }),
      } as any,
      { select: selectMock } as any,
      { agent: agentResource },
    );

    const found = await dbMissing.findById(agentResource, agentId);
    expect(found).toBeNull();
    expect(cssMissing.requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${agentContainerUrl}`]);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('findById does not swallow non-404 errors (401/403/500) from .meta fallback as null', async () => {
    for (const metaStatus of [401, 403, 500] as const) {
      const cssMetaError = createCssMockServer({
        existingContainers: [agentContainerUrl],
        containerGetOmitsCustomMeta: true,
        metaGetStatus: metaStatus,
      });
      const fallbackError = new Error(`Metadata read failed with HTTP ${metaStatus}`);
      const limitMock = vi.fn().mockRejectedValue(fallbackError);
      const whereByIriMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ whereByIri: whereByIriMock });
      const selectMock = vi.fn().mockReturnValue({ from: fromMock });
      const dbMetaError = new PodDatabase(
        {
          getAuthenticatedFetch: () => cssMetaError.fetchFn,
          getResolver: () => ({
            resolveSubject: (_table: any, record: Record<string, unknown>) => `${POD_BASE}agents/${String(record.id)}`,
            parseId: (_table: any, iri: string) => iri.replace(`${POD_BASE}agents/`, ''),
          }),
        } as any,
        { select: selectMock } as any,
        { agent: agentResource },
      );

      await expect(dbMetaError.findById(agentResource, agentId)).rejects.toThrow(fallbackError.message);
      expect(cssMetaError.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        `GET ${agentContainerUrl}`,
        `GET ${agentMetaUrl}`,
      ]);
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(whereByIriMock).toHaveBeenCalledWith(agentContainerUrl);
    }
  });

  it('keeps ordinary .ttl document inserts unchanged (still writes dcterms:modified directly)', async () => {
    const css = createCssMockServer();
    const { executor } = createExecutor(css.fetchFn);
    const now = new Date('2026-12-27T15:51:27.000Z');

    await executor.executeInsert(
      [{ id: 'hc_123.ttl', name: 'Codex Contact', createdAt: now, updatedAt: now }],
      contactResource,
      `${POD_BASE}.data/contacts/`,
      { skipResourceExistenceCheck: true },
    );

    expect(css.requests).toHaveLength(1);
    expect(css.requests[0]).toMatchObject({
      method: 'PATCH',
      url: `${POD_BASE}.data/contacts/hc_123.ttl`,
    });
    expect(css.requests[0].body).toContain(DCT_MODIFIED);
  });
});
