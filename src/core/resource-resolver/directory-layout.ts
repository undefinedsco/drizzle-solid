/**
 * Directory-resource metadata layout
 *
 * A resource whose id template ends in `/` is stored as an LDP container
 * (a "directory resource"). The container document itself only carries
 * containment triples; the resource's own RDF lives in the server-managed
 * auxiliary metadata document (`{resource}.meta`), which the Pod stores in the
 * named graph `meta:{resourceIRI}`.
 *
 * This module is the single canonical place that answers:
 *  - does this table's collection consist of directory resources?
 *  - what is the bounded metadata graph namespace for its collection?
 *  - is a returned (graph, subject) pair the resource's own facet?
 *
 * It derives the layout from the existing id template contract only. It never
 * branches on a specific model/type/provider identity and never changes the
 * shared resource definitions.
 */
import type { PodTable } from '../schema';

/** Bounded explicit metadata graph binding for a collection SELECT. */
export interface DirectoryResourceMetadataLayout {
  /** Template that identified the directory layout (explicit or id default). */
  readonly subjectTemplate: string;
  /** Canonical collection base IRI, trailing slash preserved. */
  readonly collectionBaseIri: string;
  /** Literal graph namespace: `meta:` + collectionBaseIri. */
  readonly metadataGraphPrefix: string;
}

/** Explicit metadata-graph binding handed to the SELECT builder. */
export interface ExplicitMetadataGraphSpec {
  readonly graphVariable: string;
  readonly namespacePrefix: string;
}

export const DIRECTORY_METADATA_GRAPH_VARIABLE = 'metadataGraph';

const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/**
 * Predicates on a directory resource's own subject that Solid servers (CSS
 * `ImmutableMetadataPatcher`) manage automatically in `.meta` and reject
 * client mutations to with HTTP 409 Conflict.
 */
export const SERVER_MANAGED_CONTAINER_METADATA_PREDICATES: ReadonlySet<string> = new Set([
  'http://purl.org/dc/terms/modified',
  'http://www.w3.org/ns/posix/stat#mtime',
  'http://www.w3.org/ns/posix/stat#size',
  'http://www.w3.org/ns/ldp#contains',
  'http://www.w3.org/ns/ma-ont#format',
]);

/**
 * Container/storage `rdf:type` objects managed by the Solid server on a
 * directory resource's `.meta` document.
 */
export const SERVER_MANAGED_CONTAINER_METADATA_TYPES: ReadonlySet<string> = new Set([
  'http://www.w3.org/ns/pim/space#Storage',
  'http://www.w3.org/ns/ldp#Container',
  'http://www.w3.org/ns/ldp#BasicContainer',
  'http://www.w3.org/ns/ldp#Resource',
]);

function normalizeTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

/**
 * True when an HTTP(S) resource URL denotes an LDP container (path ending in `/`).
 * Per Solid Protocol §3.1 and §5.3, PATCH requests are forbidden on containers
 * and a container's own RDF lives in its `.meta` auxiliary resource.
 */
export function isDirectoryResourceUrl(resourceUrl: string): boolean {
  if (!resourceUrl) {
    return false;
  }
  const withoutHash = resourceUrl.split('#', 1)[0];
  try {
    const parsed = new URL(withoutHash);
    return parsed.pathname.endsWith('/');
  } catch {
    return withoutHash.split('?', 1)[0].endsWith('/');
  }
}

/**
 * Return the Solid `.meta` auxiliary metadata resource URL for a directory
 * resource URL (e.g. `https://pod/agents/a1/` -> `https://pod/agents/a1/.meta`).
 */
export function directoryMetadataResourceUrl(containerUrl: string): string {
  const withoutHash = containerUrl.split('#', 1)[0];
  try {
    const parsed = new URL(withoutHash);
    parsed.search = '';
    parsed.hash = '';
    if (parsed.pathname.endsWith('/.meta')) {
      return parsed.toString();
    }
    parsed.pathname = `${normalizeTrailingSlash(parsed.pathname)}.meta`;
    return parsed.toString();
  } catch {
    const withoutQuery = withoutHash.split('?', 1)[0];
    if (withoutQuery.endsWith('/.meta')) {
      return withoutQuery;
    }
    return `${normalizeTrailingSlash(withoutQuery)}.meta`;
  }
}

/**
 * Whether a predicate on a directory resource's own subject is managed by the
 * Solid server inside `.meta` (and therefore rejected with HTTP 409 if mutated
 * by a client PATCH).
 */
export function isServerManagedContainerMetadataPredicate(predicateIri: string): boolean {
  return SERVER_MANAGED_CONTAINER_METADATA_PREDICATES.has(predicateIri);
}

/**
 * Whether a `(subject, predicate, object)` triple in a directory resource's
 * `.meta` document is server-managed and must not be mutated or deleted by
 * client metadata patches.
 */
export function isServerManagedContainerMetadataTriple(
  containerUrl: string,
  subjectIri: string,
  predicateIri: string,
  objectIri?: string,
): boolean {
  if (subjectIri !== containerUrl) {
    return false;
  }
  if (SERVER_MANAGED_CONTAINER_METADATA_PREDICATES.has(predicateIri)) {
    return true;
  }
  if (predicateIri === RDF_TYPE_IRI && objectIri !== undefined) {
    return SERVER_MANAGED_CONTAINER_METADATA_TYPES.has(objectIri);
  }
  return false;
}

function readIdDefaultTemplate(table: PodTable): string | undefined {
  const defaultValue = (table as unknown as {
    columns?: Record<string, { options?: { defaultValue?: unknown } }>;
  }).columns?.id?.options?.defaultValue;
  return typeof defaultValue === 'string' ? defaultValue : undefined;
}

/**
 * The storage template for a table: an explicit subjectTemplate wins, else the
 * id column default (the shape shared Models use, e.g. `{key}/`).
 */
export function getTableSubjectTemplate(table: PodTable): string | undefined {
  const explicit = table.getSubjectTemplate?.() ?? table.config?.subjectTemplate;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const fromIdDefault = readIdDefaultTemplate(table);
  return fromIdDefault && fromIdDefault.trim().length > 0 ? fromIdDefault.trim() : undefined;
}

/**
 * Resolve the directory-resource layout for a table, or null for ordinary
 * document/fragment layouts.
 *
 * `collectionBaseIri` must be the table's canonical collection base (the
 * container whose children are the rows), not a per-database endpoint.
 */
export function resolveDirectoryResourceMetadataLayout(
  table: PodTable,
  collectionBaseIri: string,
): DirectoryResourceMetadataLayout | null {
  if (!collectionBaseIri) {
    return null;
  }

  const subjectTemplate = getTableSubjectTemplate(table);
  if (!subjectTemplate || !subjectTemplate.endsWith('/') || subjectTemplate.startsWith('#')) {
    return null;
  }

  const base = normalizeTrailingSlash(collectionBaseIri);
  return {
    subjectTemplate,
    collectionBaseIri: base,
    metadataGraphPrefix: `meta:${base}`,
  };
}

/** Build the explicit graph binding consumed by the SELECT builder. */
export function toExplicitMetadataGraphSpec(
  layout: DirectoryResourceMetadataLayout,
  graphVariable: string = DIRECTORY_METADATA_GRAPH_VARIABLE,
): ExplicitMetadataGraphSpec {
  return {
    graphVariable,
    namespacePrefix: layout.metadataGraphPrefix,
  };
}

/** The metadata graph IRI that stores one directory resource's facet. */
export function metadataGraphIriForSubject(subjectIri: string): string {
  return `meta:${subjectIri}`;
}

/**
 * A collection result row is this resource's own facet only when its graph is
 * exactly `meta:{subject}` and both stay inside the bounded collection
 * namespace. Foreign metadata about another IRI can never become a row.
 */
export function isOwnDirectoryMetadataRow(
  layout: DirectoryResourceMetadataLayout,
  graphIri: unknown,
  subjectIri: unknown,
): boolean {
  if (typeof graphIri !== 'string' || typeof subjectIri !== 'string') {
    return false;
  }
  if (!graphIri.startsWith(layout.metadataGraphPrefix)) {
    return false;
  }
  if (!subjectIri.startsWith(layout.collectionBaseIri)) {
    return false;
  }
  return graphIri === metadataGraphIriForSubject(subjectIri);
}
