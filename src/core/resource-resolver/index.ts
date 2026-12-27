/**
 * ResourceResolver Module
 *
 * Provides abstraction for fragment vs document mode resource resolution
 */

export type { ResourceResolver, ResourceResolverFactory } from './types';
export { BaseResourceResolver } from './base-resolver';
export { FragmentResourceResolver } from './fragment-resolver';
export { DocumentResourceResolver } from './document-resolver';
export { ResourceResolverFactoryImpl, getResourceMode } from './factory';
export {
  DIRECTORY_METADATA_GRAPH_VARIABLE,
  SERVER_MANAGED_CONTAINER_METADATA_PREDICATES,
  SERVER_MANAGED_CONTAINER_METADATA_TYPES,
  directoryMetadataResourceUrl,
  getTableSubjectTemplate,
  isDirectoryResourceUrl,
  isOwnDirectoryMetadataRow,
  isServerManagedContainerMetadataPredicate,
  isServerManagedContainerMetadataTriple,
  metadataGraphIriForSubject,
  resolveDirectoryResourceMetadataLayout,
  toExplicitMetadataGraphSpec,
} from './directory-layout';
export type {
  DirectoryResourceMetadataLayout,
  ExplicitMetadataGraphSpec,
} from './directory-layout';
