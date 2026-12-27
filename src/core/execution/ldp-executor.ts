/**
 * LDP Executor Implementation
 *
 * 负责 LDP 模式下的写操作 (N3 Patch)，剥离自 PodDialect
 */

import type { PodTable } from '../schema';
import type { ComunicaSPARQLExecutor } from '../sparql-executor';
import { TripleBuilderImpl } from '../triple/builder';
import type { UriResolver } from '../uri';
import {
  directoryMetadataResourceUrl,
  isDirectoryResourceUrl,
  isServerManagedContainerMetadataPredicate,
  isServerManagedContainerMetadataTriple,
} from '../resource-resolver/directory-layout';

const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

type QueryBinding = {
  get: (key: string) => unknown;
};

type QueryTerm = {
  termType?: string;
  value?: string;
};

function getContainerUrl(resourceUrl: string): string | null {
  try {
    const parsed = new URL(resourceUrl);
    const trimmedPath = parsed.pathname.endsWith('/')
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname;
    const lastSlash = trimmedPath.lastIndexOf('/');
    if (lastSlash < 0) {
      return null;
    }

    parsed.pathname = trimmedPath.slice(0, lastSlash + 1);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const trimmed = resourceUrl.endsWith('/') ? resourceUrl.slice(0, -1) : resourceUrl;
    const lastSlash = trimmed.lastIndexOf('/');
    return lastSlash > 0 ? trimmed.slice(0, lastSlash + 1) : null;
  }
}

export class LdpExecutor {
  private sparqlExecutor: ComunicaSPARQLExecutor;
  private fetchFn: typeof fetch;
  private tripleBuilder: TripleBuilderImpl;
  private uriResolver: UriResolver;

  constructor(sparqlExecutor: ComunicaSPARQLExecutor, fetchFn: typeof fetch, uriResolver: UriResolver) {
    this.sparqlExecutor = sparqlExecutor;
    this.fetchFn = fetchFn;
    this.uriResolver = uriResolver;
    this.tripleBuilder = new TripleBuilderImpl(uriResolver);
  }

  /**
   * 设置表注册表（用于 URI 引用自动补全）
   * @param classRegistry rdfClass -> tables[] 的映射
   * @param nameRegistry tableName -> table 的映射
   */
  setTableRegistry(
    classRegistry: Map<string, PodTable[]>,
    nameRegistry: Map<string, PodTable>
  ): void {
    this.tripleBuilder.setTableRegistry(classRegistry, nameRegistry);
  }

  /**
   * 设置基础 URI
   */
  setBaseUri(uri: string): void {
    this.tripleBuilder.setBaseUri(uri);
  }

  /**
   * 执行 INSERT 操作
   */
  async executeInsert(
    rows: any[],
    table: PodTable,
    resourceUrl: string,
    options: {
      ensureContainerExists?: (containerUrl: string) => Promise<void>;
      repairContainerOnWriteFailure?: (containerUrl: string) => Promise<void>;
      skipResourceExistenceCheck?: boolean;
      tableRegistry?: Map<string, PodTable[]>;
      tableNameRegistry?: Map<string, PodTable>;
    } = {}
  ): Promise<any[]> {
    if (options.tableRegistry && options.tableNameRegistry) {
      this.setTableRegistry(options.tableRegistry, options.tableNameRegistry);
    }

    const insertTriples: string[] = [];

    rows.forEach((row, idx) => {
      // 使用 SubjectResolver 生成 URI
      const subject = this.uriResolver.resolveSubject(table, row, idx);
      (table as any).__currentRecord = row;

      try {
        // 1. rdf:type
        const typeTriple = this.tripleBuilder.buildTypeTriple(subject, table.config.type as string);
        insertTriples.push(...this.tripleBuilder.toN3Strings([typeTriple]));

        // 2. 处理所有列（跳过纯主键列）
        Object.entries(table.columns ?? {}).forEach(([key, col]) => {
          if (row[key] === undefined || row[key] === null) return;

          // 跳过纯主键列（predicate 为 @id 的列）
          // 这类列只用于生成 subject URI，不需要单独的三元组
          // 但如果主键列有显式的 predicate（如 schema:identifier），则应该写入
          if ((col as any)._virtualId) return;
          const predicate = (col as any).options?.predicate || (col as any)._predicateUri;
          if (predicate === '@id') return;

          const result = this.tripleBuilder.buildInsert(subject, col as any, row[key], table);
          insertTriples.push(...this.tripleBuilder.toN3Strings(result.triples));

          if (result.childTriples && result.childTriples.length > 0) {
            insertTriples.push(...this.tripleBuilder.toN3Strings(result.childTriples));
          }
        });
      } finally {
        delete (table as any).__currentRecord;
      }
    });

    if (insertTriples.length === 0) {
      return [];
    }

    const mode = this.uriResolver.getResourceMode(table);

    // Document Mode: 每条记录写入各自的文件
    // 但如果多条记录共享同一个资源 URL（如同一天的 messages.ttl），则合并写入
    if (mode === 'document') {
      // 按 resourceUrl 分组收集三元组
      const resourceTriples = new Map<string, { triples: string[]; hasFragmentSubject: boolean }>();

      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const subject = this.uriResolver.resolveSubject(table, row, idx);
        (table as any).__currentRecord = row;

        try {
          // 从 subject URI 提取资源 URL (去掉 fragment 如果有)
          const docResourceUrl = this.uriResolver.getResourceUrl(subject);
          const isDirectoryResource = isDirectoryResourceUrl(docResourceUrl);

          // 收集该记录的三元组
          const recordTriples: string[] = [];
          const rdfClass = table.config.type as string;
          if (
            !isDirectoryResource ||
            !isServerManagedContainerMetadataTriple(docResourceUrl, subject, RDF_TYPE_IRI, rdfClass)
          ) {
            const typeTriple = this.tripleBuilder.buildTypeTriple(subject, rdfClass);
            recordTriples.push(...this.tripleBuilder.toN3Strings([typeTriple]));
          }

          Object.entries(table.columns ?? {}).forEach(([key, col]) => {
            if (row[key] === undefined || row[key] === null) return;
            // 跳过纯主键列（predicate 为 @id 的列）
            if ((col as any)._virtualId) return;
            const predicate = (col as any).options?.predicate || (col as any)._predicateUri;
            if (predicate === '@id') return;
            if (isDirectoryResource && subject === docResourceUrl) {
              const predicateUri = this.tripleBuilder.getPredicateUri(col as any, table);
              if (isServerManagedContainerMetadataPredicate(predicateUri)) {
                return;
              }
            }
            const result = this.tripleBuilder.buildInsert(subject, col as any, row[key], table);
            recordTriples.push(...this.tripleBuilder.toN3Strings(result.triples));
            if (result.childTriples && result.childTriples.length > 0) {
              recordTriples.push(...this.tripleBuilder.toN3Strings(result.childTriples));
            }
          });

          if (recordTriples.length === 0 && !isDirectoryResource) continue;

          // 按 resourceUrl 分组
          const existing = resourceTriples.get(docResourceUrl) || {
            triples: [],
            hasFragmentSubject: false,
          };
          existing.triples.push(...recordTriples);
          existing.hasFragmentSubject = existing.hasFragmentSubject || subject.includes('#');
          resourceTriples.set(docResourceUrl, existing);
        } finally {
          delete (table as any).__currentRecord;
        }
      }

      // 对每个唯一的 resourceUrl 执行一次写入
      const results: any[] = [];
      for (const [docResourceUrl, group] of resourceTriples.entries()) {
        if (isDirectoryResourceUrl(docResourceUrl)) {
          const dirResult = await this.executeDirectoryResourceInsert(
            docResourceUrl,
            group.triples,
            options,
          );
          results.push(dirResult);
          continue;
        }

        const triples = group.triples;
        const containerUrl = getContainerUrl(docResourceUrl);
        if (containerUrl && options.ensureContainerExists) {
          await options.ensureContainerExists(containerUrl);
        }

        // 检查资源是否已存在，如果存在则使用 PATCH 追加。
        // Some Solid sidecars are slow or unreliable on HEAD; callers that own
        // resource creation can skip this probe and fall back from PATCH to PUT.
        let resourceExists = false;
        if (!options.skipResourceExistenceCheck) {
          const headRes = await this.fetchFn(docResourceUrl, { method: 'HEAD' });
          resourceExists = headRes.ok || headRes.status === 405;
        }

        let response;
        let via: 'patch' | 'put';
        if (options.skipResourceExistenceCheck) {
          const sparql = `INSERT DATA {\n${triples.join('\n')}\n}`;
          response = await this.fetchFn(docResourceUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/sparql-update' },
            body: sparql
          });
          via = 'patch';

          if (response.status === 404) {
            const body = triples.join('\n');
            response = await this.fetchFn(docResourceUrl, {
              method: 'PUT',
              headers: { 'Content-Type': 'text/turtle' },
              body
            });
            via = 'put';
            response = await this.repairContainerAndRetryPutIfNeeded(
              response,
              containerUrl,
              docResourceUrl,
              body,
              'text/turtle',
              options.repairContainerOnWriteFailure,
            );
          }
        } else if (resourceExists) {
          // 资源已存在，使用 SPARQL UPDATE 追加三元组
          const sparql = `INSERT DATA {\n${triples.join('\n')}\n}`;

          response = await this.fetchFn(docResourceUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/sparql-update' },
            body: sparql
          });
          via = 'patch';
        } else {
          // 资源不存在，使用 PUT 创建
          const body = triples.join('\n');

          response = await this.fetchFn(docResourceUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'text/turtle' },
            body
          });
          via = 'put';
        }

        if (![200, 201, 202, 204, 205].includes(response.status)) {
          const text = await response.text().catch(() => '');
          throw new Error(`Write failed for ${docResourceUrl}: ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`);
        }

        await this.sparqlExecutor.invalidateHttpCache(docResourceUrl);
        const lastSlash = docResourceUrl.lastIndexOf('/');
        if (lastSlash > 0) {
          const containerUrl = docResourceUrl.slice(0, lastSlash + 1);
          await this.sparqlExecutor.invalidateHttpCache(containerUrl);
        }
        // Also invalidate global cache to ensure SPARQL endpoint queries see the new data
        await this.sparqlExecutor.invalidateHttpCache(undefined as any).catch(() => undefined);
        results.push({ success: true, source: docResourceUrl, status: response.status, via });
      }
      return results;
    }

    // Fragment Mode: 所有记录写入同一个文件
    // 使用 SPARQL UPDATE (INSERT DATA) 进行插入
    const containerUrl = getContainerUrl(resourceUrl);
    if (containerUrl && options.ensureContainerExists) {
      await options.ensureContainerExists(containerUrl);
    }

    const sparql = `INSERT DATA {\n${insertTriples.join('\n')}\n}`;
    
    let response = await this.fetchFn(resourceUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/sparql-update' },
      body: sparql
    });

    // 如果返回 201（创建）但实际可能没创建资源，验证一下
    // 如果资源不存在 (404) 或创建后仍不可访问，先 PUT 创建再重试
    if (response.status === 404 || response.status === 201) {
      // 验证资源是否真的存在
      const needsCreate = options.skipResourceExistenceCheck
        ? true
        : await this.fetchFn(resourceUrl, { method: 'HEAD' }).then((checkRes) => !checkRes.ok && checkRes.status !== 405);
      if (needsCreate) {
        // 资源不存在，先创建
        let createRes = await this.fetchFn(resourceUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/turtle' },
          body: ''
        });
        createRes = await this.repairContainerAndRetryPutIfNeeded(
          createRes,
          containerUrl,
          resourceUrl,
          '',
          'text/turtle',
          options.repairContainerOnWriteFailure,
        );
        if (createRes.ok || createRes.status === 409 || createRes.status === 201) {
          // 重试 SPARQL UPDATE
          response = await this.fetchFn(resourceUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/sparql-update' },
            body: sparql
          });
        }
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const err: any = new Error(`SPARQL UPDATE INSERT failed: ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`);
      err.status = response.status;
      throw err;
    }

    // 清理缓存：资源本身和容器
    await this.sparqlExecutor.invalidateHttpCache(resourceUrl);
    const lastSlash = resourceUrl.lastIndexOf('/');
    if (lastSlash > 0) {
      const containerUrl = resourceUrl.slice(0, lastSlash + 1);
      await this.sparqlExecutor.invalidateHttpCache(containerUrl);
    }
    // Also invalidate global cache to ensure SPARQL endpoint queries see the new data
    await this.sparqlExecutor.invalidateHttpCache(undefined as any).catch(() => undefined);

    return [{ success: true, source: resourceUrl, status: response.status, via: 'sparql-update' }];
  }

  private async executeDirectoryResourceInsert(
    containerUrl: string,
    triples: string[],
    options: {
      ensureContainerExists?: (containerUrl: string) => Promise<void>;
      repairContainerOnWriteFailure?: (containerUrl: string) => Promise<void>;
      skipResourceExistenceCheck?: boolean;
    },
  ): Promise<{ success: true; source: string; status: number; via: 'put+meta-patch' | 'meta-patch' | 'meta-n3' }> {
    const parentContainerUrl = getContainerUrl(containerUrl);
    if (parentContainerUrl && options.ensureContainerExists) {
      await options.ensureContainerExists(parentContainerUrl);
    }

    const metadataUrl = directoryMetadataResourceUrl(containerUrl);
    let containerExists = false;
    let createdContainer = false;

    if (!options.skipResourceExistenceCheck) {
      const headRes = await this.fetchFn(containerUrl, { method: 'HEAD' });
      containerExists = headRes.ok || headRes.status === 405;
    }

    const createContainer = async (): Promise<Response> => {
      return await this.fetchFn(containerUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'text/turtle',
          'Link': '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"',
          'If-None-Match': '*',
        },
        body: '',
      });
    };

    if (!containerExists) {
      let putRes = await createContainer();
      if (putRes.status === 404 && parentContainerUrl && options.repairContainerOnWriteFailure) {
        await options.repairContainerOnWriteFailure(parentContainerUrl);
        putRes = await createContainer();
      }

      if ([200, 201, 202, 204, 205].includes(putRes.status)) {
        createdContainer = true;
      } else if (putRes.status === 409 || putRes.status === 412) {
        // CSS returns 409 ("Existing containers cannot be updated via PUT.")
        // and other Solid servers return 412 (If-None-Match: *) when the
        // container already exists. Proceed to PATCH `.meta`; if the container
        // is actually absent, the `.meta` PATCH below surfaces the failure.
        containerExists = true;
      } else {
        const text = await putRes.text().catch(() => '');
        throw new Error(`Write failed for ${containerUrl}: ${putRes.status} ${putRes.statusText}${text ? ` - ${text}` : ''}`);
      }
    }

    let status = 201;
    let via: 'put+meta-patch' | 'meta-patch' | 'meta-n3' = createdContainer ? 'put+meta-patch' : 'meta-patch';

    if (triples.length > 0) {
      const sparql = `INSERT DATA {\n${triples.join('\n')}\n}`;
      let patchRes = await this.fetchFn(metadataUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/sparql-update' },
        body: sparql,
      });

      if (
        !createdContainer &&
        (patchRes.status === 404 || patchRes.status === 409) &&
        parentContainerUrl &&
        options.repairContainerOnWriteFailure
      ) {
        const errorBody = await patchRes.clone().text().catch(() => '');
        if (patchRes.status === 404 || errorBody.includes('Metadata resources can not be created directly')) {
          await options.repairContainerOnWriteFailure(parentContainerUrl);
          const retryPut = await createContainer();
          if ([200, 201, 202, 204, 205, 409, 412].includes(retryPut.status)) {
            if ([200, 201, 202, 204, 205].includes(retryPut.status)) {
              createdContainer = true;
              via = 'put+meta-patch';
            }
            patchRes = await this.fetchFn(metadataUrl, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/sparql-update' },
              body: sparql,
            });
          }
        }
      }

      if (patchRes.status === 415 || patchRes.status === 405) {
        const n3Res = await this.executeN3PatchInternal(metadataUrl, [], triples);
        status = n3Res[0]?.status ?? 200;
        via = 'meta-n3';
      } else {
        if (![200, 201, 202, 204, 205].includes(patchRes.status)) {
          const text = await patchRes.text().catch(() => '');
          throw new Error(`Write failed for ${metadataUrl}: ${patchRes.status} ${patchRes.statusText}${text ? ` - ${text}` : ''}`);
        }
        status = patchRes.status;
      }
    }

    await this.sparqlExecutor.invalidateHttpCache(metadataUrl);
    await this.sparqlExecutor.invalidateHttpCache(containerUrl);
    if (parentContainerUrl) {
      await this.sparqlExecutor.invalidateHttpCache(parentContainerUrl);
    }
    await this.sparqlExecutor.invalidateHttpCache(undefined as any).catch(() => undefined);

    return { success: true, source: containerUrl, status, via };
  }

  private async repairContainerAndRetryPutIfNeeded(
    response: Response,
    containerUrl: string | null,
    resourceUrl: string,
    body: string,
    contentType: string,
    repairContainer?: (containerUrl: string) => Promise<void>,
  ): Promise<Response> {
    if (!repairContainer || !containerUrl || !this.isMissingParentContainerResponse(response)) {
      return response;
    }

    await repairContainer(containerUrl);
    return await this.fetchFn(resourceUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
    });
  }

  private isMissingParentContainerResponse(response: Response): boolean {
    return response.status === 404 || response.status === 409;
  }

  /**
   * 执行 UPDATE 操作
   */
  async executeUpdate(
    table: PodTable,
    data: Record<string, any>,
    subjects: string[],
    resourceUrl: string
  ): Promise<any[]> {
    if (!subjects.length) {
      return [];
    }

    const results: any[] = [];
    const mode = this.uriResolver.getResourceMode(table);

    for (const subject of subjects) {
      // Document mode: 从 subject URI 获取资源 URL
      const targetResourceUrl = mode === 'document'
        ? this.uriResolver.getResourceUrl(subject)
        : resourceUrl;
      const isDirectory = isDirectoryResourceUrl(targetResourceUrl);
      const patchTargetUrl = isDirectory
        ? directoryMetadataResourceUrl(targetResourceUrl)
        : targetResourceUrl;
      const directoryContainerUrl = isDirectory ? targetResourceUrl : undefined;

      // 1. 获取普通字段的 Patch 数据（无 WHERE 子句）
      const patchData = await this.buildUpdatePatchPayload(
        subject,
        table,
        data,
        patchTargetUrl,
        directoryContainerUrl,
      );
      
      if (!patchData) continue;
      
      const { deleteTriples, insertTriples, deleteWherePatterns } = patchData;
      
      // 2. 处理内联对象字段（TripleBuilder 的 buildDelete 和 buildInsert 已经处理了逻辑）
      // 但我们需要先查询旧的内联对象以便删除
      // 这里需要特殊的逻辑来处理"更新"语义：先删旧的，再插新的
      
      // 额外的内联对象清理逻辑
      const entries = Object.entries(data).filter(([, value]) => value !== undefined);
      for (const [key] of entries) {
        // 跳过系统字段
        if (key === '@id' || key === 'subject') continue;
        
        const col = (table as any).columns?.[key] as any;
        if (!col) continue;
        
        // 跳过虚拟 ID 列
        if ((col as any)._virtualId || col.options?.predicate === '@id') continue;
        
        // 检查是否是内联对象列
        const isInline = col.dataType === 'object' || col.dataType === 'json' || 
                       (col.dataType === 'array' && (col.elementType === 'object' || col.options?.baseType === 'object'));
        
        if (!isInline) continue;

        const predicate = this.tripleBuilder.getPredicateUri(col, table);

        // A. 查找旧的内联对象
        // Read the LDP document directly; a .ttl resource is not a SPARQL endpoint.
        const childUris = await this.fetchExistingObjects(patchTargetUrl, subject, predicate);

        for (const childUriRaw of childUris) {
           let childUri = childUriRaw;
           if (!childUri.startsWith('<') && !childUri.startsWith('_:')) {
             childUri = `<${childUri}>`;
           }

           // 删除链接: <subject> <predicate> <childUri> .
           deleteTriples.push(`<${subject}> <${predicate}> ${childUri} .`);

           // 删除子对象的所有三元组 (递归)
           if (childUri.startsWith('<')) {
             const cleanUri = childUri.slice(1, -1);
             const childTriples = await this.fetchRecursiveTriplesToDelete(
               cleanUri,
               table,
               patchTargetUrl,
               new Set<string>(),
               directoryContainerUrl,
             );
             deleteTriples.push(...childTriples);
           }
        }

        // B. 插入逻辑由 buildInsert 处理，已经包含在 patchData.insertTriples 中
      }

      // 去重和冲突检查
      const uniqueDeletes = Array.from(new Set(deleteTriples));
      const uniqueInserts = Array.from(new Set(insertTriples));

      // CSS N3 Patch forbids deleting and inserting the same triple in one patch
      const finalDeletes = uniqueDeletes.filter(t => !uniqueInserts.includes(t));
      const finalInserts = uniqueInserts.filter(t => !uniqueDeletes.includes(t));

      if (finalDeletes.length === 0 && finalInserts.length === 0) {
          continue;
      }

      const res = await this.executeN3Patch(patchTargetUrl, finalDeletes, finalInserts, [], deleteWherePatterns);
      if (isDirectory) {
        await this.sparqlExecutor.invalidateHttpCache(targetResourceUrl);
        const parentContainerUrl = getContainerUrl(targetResourceUrl);
        if (parentContainerUrl) {
          await this.sparqlExecutor.invalidateHttpCache(parentContainerUrl);
        }
        results.push(...res.map((entry) => ({ ...entry, source: targetResourceUrl })));
      } else {
        results.push(...res);
      }
      
      // Delay between updates to prevent server overload/locking
      await new Promise(r => setTimeout(r, 200));
    }

    return results;
  }

  /**
   * 执行 DELETE 操作
   */
  async executeDelete(
    subjects: string[],
    table: PodTable,
    resourceUrl: string
  ): Promise<any[]> {
    const results: any[] = [];
    const mode = this.uriResolver.getResourceMode(table);

    for (const subject of subjects) {
      try {
        // Document mode: 从 subject URI 获取资源 URL
        const targetResourceUrl = mode === 'document'
          ? this.uriResolver.getResourceUrl(subject)
          : resourceUrl;

        if (isDirectoryResourceUrl(targetResourceUrl)) {
          const dirDeleteRes = await this.executeDirectoryResourceDelete(subject, table, targetResourceUrl);
          results.push(...dirDeleteRes);
          continue;
        }

        // Recursively fetch all triples for this subject and its inline children
        const deleteTriples = await this.fetchRecursiveTriplesToDelete(subject, table, targetResourceUrl);
        const uniqueDeletes = Array.from(new Set(deleteTriples));

        if (uniqueDeletes.length > 0) {
          const patchRes = await this.executeN3Patch(
            targetResourceUrl,
            uniqueDeletes,
            [],
            [] // Empty WHERE since we delete explicit triples
          );
          results.push(...patchRes);
        }
      } catch (error) {
        console.error(`[DELETE] Failed to delete subject ${subject}:`, error);
        throw error;
      }
    }

    return results;
  }

  private async executeDirectoryResourceDelete(
    subject: string,
    table: PodTable,
    containerUrl: string,
  ): Promise<any[]> {
    const metadataUrl = directoryMetadataResourceUrl(containerUrl);
    const parentContainerUrl = getContainerUrl(containerUrl);

    if (subject === containerUrl) {
      const deleteResponse = await this.fetchFn(containerUrl, { method: 'DELETE' });
      if (deleteResponse.ok || deleteResponse.status === 404) {
        await this.sparqlExecutor.invalidateHttpCache(metadataUrl);
        await this.sparqlExecutor.invalidateHttpCache(containerUrl);
        if (parentContainerUrl) {
          await this.sparqlExecutor.invalidateHttpCache(parentContainerUrl);
        }
        await this.sparqlExecutor.invalidateHttpCache(undefined as any).catch(() => undefined);
        return [{ success: true, source: containerUrl, status: deleteResponse.status, via: 'delete' }];
      }

      if (deleteResponse.status !== 409) {
        const text = await deleteResponse.text().catch(() => '');
        const error: any = new Error(
          `DELETE failed for ${containerUrl}: ${deleteResponse.status} ${deleteResponse.statusText}${text ? ` - ${text}` : ''}`
        );
        error.status = deleteResponse.status;
        throw error;
      }
      // Non-empty container (409 "Can only delete empty containers."): remove
      // only the client-writable entity RDF from `.meta` without touching files.
    }

    const deleteTriples = await this.fetchRecursiveTriplesToDelete(
      subject,
      table,
      metadataUrl,
      new Set<string>(),
      containerUrl,
    );
    const uniqueDeletes = Array.from(new Set(deleteTriples));

    if (uniqueDeletes.length === 0) {
      return [];
    }

    const patchRes = await this.executeN3Patch(metadataUrl, uniqueDeletes, [], []);
    await this.sparqlExecutor.invalidateHttpCache(containerUrl);
    if (parentContainerUrl) {
      await this.sparqlExecutor.invalidateHttpCache(parentContainerUrl);
    }
    await this.sparqlExecutor.invalidateHttpCache(undefined as any).catch(() => undefined);
    return patchRes.map((entry) => ({ ...entry, source: containerUrl }));
  }

  // ================= Private Helpers =================

  /**
   * Execute a function with exponential backoff retry on server errors
   */
  private async retryWithBackoff<T>(
    fn: () => Promise<{ response: Response | null; result?: T; shouldRetry: boolean; fallback?: () => Promise<T> }>,
    maxRetries = 3
  ): Promise<{ response: Response | null; result?: T; lastError?: unknown }> {
    let response: Response | null = null;
    let lastError: unknown;

    for (let i = 0; i < maxRetries; i++) {
      try {
        const outcome = await fn();
        response = outcome.response;

        if (outcome.result !== undefined) {
          return { response, result: outcome.result };
        }

        if (outcome.fallback) {
          const fallbackResult = await outcome.fallback();
          return { response, result: fallbackResult };
        }

        if (!outcome.shouldRetry) {
          break;
        }

        await new Promise(r => setTimeout(r, 1000 * (i + 1)));
      } catch (e) {
        lastError = e;
        if (i < maxRetries - 1) {
          await new Promise(r => setTimeout(r, 1000 * (i + 1)));
        }
      }
    }

    return { response, lastError };
  }

  /**
   * Build error from failed response
   */
  private async buildPatchError(
    response: Response | null,
    lastError: unknown,
    errorPrefix: string
  ): Promise<Error> {
    const text = response ? await response.text().catch(() => '') : '';
    const status = response ? response.status : 'Network Error';
    const statusText = response ? response.statusText : (lastError instanceof Error ? lastError.message : String(lastError));
    const error: any = new Error(`${errorPrefix} failed: ${status} ${statusText}${text ? ` - ${text}` : ''}`);
    error.status = status;
    return error;
  }

  private async buildUpdatePatchPayload(
    subject: string,
    table: PodTable,
    data: Record<string, any>,
    resourceUrl: string,
    directoryContainerUrl?: string,
  ): Promise<{ deleteTriples: string[]; insertTriples: string[]; deleteWherePatterns: string[] } | null> {
    const deleteTriples: string[] = [];
    const insertTriples: string[] = [];
    const deleteWherePatterns: string[] = [];

    for (const [key, rawValue] of Object.entries(data)) {
      if (rawValue === undefined) continue;
      
      // 跳过 @id 和 subject 等系统字段（不允许修改主键）
      if (key === '@id' || key === 'subject') continue;
      
      const col = (table as any).columns?.[key] as any;
      if (!col) continue;
      
      // 跳过虚拟 ID 列（predicate 是 @id，不是有效的 RDF URI）
      if ((col as any)._virtualId || col.options?.predicate === '@id') continue;

      const predicate = this.tripleBuilder.getPredicateUri(col, table);
      if (
        directoryContainerUrl &&
        subject === directoryContainerUrl &&
        isServerManagedContainerMetadataPredicate(predicate)
      ) {
        continue;
      }
      
      // 内联对象特殊处理在 executeUpdate 主循环中做
      const isInline = col.dataType === 'object' || col.dataType === 'json' || 
                     (col.dataType === 'array' && (col.elementType === 'object' || col.options?.baseType === 'object'));
      
      if (isInline) {
        // 只处理插入部分，删除部分由主循环处理
        if (rawValue !== null) {
            const result = this.tripleBuilder.buildInsert(subject, col, rawValue, table);
            insertTriples.push(...this.tripleBuilder.toN3Strings(result.triples));
            if (result.childTriples) {
                insertTriples.push(...this.tripleBuilder.toN3Strings(result.childTriples));
            }
        }
        continue;
      }

      const isInverse = Boolean(col.options?.inverse);

      if (isInverse) {
        const existingSubjects = await this.fetchInverseSubjects(resourceUrl, subject, predicate);
        const existingTriples = existingSubjects.map((existingSubject) => {
          let subjectTerm = existingSubject;
          if (!subjectTerm.startsWith('<') && !subjectTerm.startsWith('_:')) {
            subjectTerm = `<${subjectTerm}>`;
          }
          return `${subjectTerm} <${predicate}> <${subject}> .`;
        });
        const nextTriples = rawValue === null
          ? []
          : this.tripleBuilder.toN3Strings(this.tripleBuilder.buildInsert(subject, col, rawValue, table).triples);
        if (this.sameTripleSet(existingTriples, nextTriples)) {
          continue;
        }
        deleteTriples.push(...existingTriples);
        insertTriples.push(...nextTriples);
        continue;
      }

      const existingValues = await this.fetchExistingObjects(resourceUrl, subject, predicate);
      const existingTriples = existingValues.map((existing) => `<${subject}> <${predicate}> ${existing} .`);
      const nextTriples = rawValue === null
        ? []
        : this.tripleBuilder.toN3Strings(this.tripleBuilder.buildInsert(subject, col, rawValue, table).triples);
      if (this.sameTripleSet(existingTriples, nextTriples)) {
        continue;
      }
      deleteTriples.push(...existingTriples);
      insertTriples.push(...nextTriples);
    }

    return { deleteTriples, insertTriples, deleteWherePatterns };
  }

  private sameTripleSet(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
      return false;
    }
    const rightSet = new Set(right);
    return left.every((triple) => rightSet.has(triple));
  }

  /**
   * 执行更新操作
   *
   * 优先尝试 SPARQL UPDATE (application/sparql-update)，
   * xpod 内部使用 SPARQL，标准 CSS 也支持。
   * 如果失败，回退到 N3 Patch。
   */
  private async executeN3Patch(
    resourceUrl: string,
    deleteTriples: string[],
    insertTriples: string[],
    wherePatterns: string[] = [],
    deleteWherePatterns: string[] = []
  ): Promise<any[]> {
    if (deleteTriples.length === 0 && insertTriples.length === 0 && deleteWherePatterns.length === 0) {
      return [];
    }

    const patchUrl = isDirectoryResourceUrl(resourceUrl)
      ? directoryMetadataResourceUrl(resourceUrl)
      : resourceUrl;
    const sparqlUpdate = this.buildSparqlUpdate(deleteTriples, insertTriples, deleteWherePatterns);

    const { response, result, lastError } = await this.retryWithBackoff<any[]>(async () => {
      const res = await this.fetchFn(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/sparql-update' },
        body: sparqlUpdate
      });

      if (res.ok) {
        await this.sparqlExecutor.invalidateHttpCache(patchUrl);
        return {
          response: res,
          result: [{ success: true, source: patchUrl, status: res.status, via: 'sparql-update' }],
          shouldRetry: false
        };
      }

      // SPARQL UPDATE not supported, fallback to N3 Patch
      if (res.status === 415 || res.status === 405) {
        const fallbackDeletes = deleteWherePatterns.length > 0
          ? [...deleteTriples, ...deleteWherePatterns]
          : deleteTriples;
        const fallbackWhere = deleteWherePatterns.length > 0
          ? deleteWherePatterns
          : wherePatterns;
        return {
          response: res,
          shouldRetry: false,
          fallback: () => this.executeN3PatchInternal(patchUrl, fallbackDeletes, insertTriples, fallbackWhere)
        };
      }

      // Server error, retry
      const shouldRetry = res.status >= 500 || res.status === 409;
      return { response: res, shouldRetry };
    });

    if (result) {
      return result;
    }

    throw await this.buildPatchError(response, lastError, 'SPARQL UPDATE');
  }

  /**
   * 构建 SPARQL UPDATE 查询
   */
  private buildSparqlUpdate(
    deleteTriples: string[],
    insertTriples: string[],
    deleteWherePatterns: string[]
  ): string {
    const parts: string[] = [];
    
    if (deleteWherePatterns.length > 0) {
      for (const pattern of deleteWherePatterns) {
        parts.push(`DELETE WHERE {\n${pattern}\n}`);
      }
    }

    if (deleteTriples.length > 0) {
      parts.push(`DELETE DATA {\n${deleteTriples.join('\n')}\n}`);
    }
    
    if (insertTriples.length > 0) {
      parts.push(`INSERT DATA {\n${insertTriples.join('\n')}\n}`);
    }
    
    // 如果同时有删除和插入，用分号连接（CSS 支持多条语句）
    return parts.join(';\n');
  }

  /**
   * 内部 N3 Patch 实现（作为 SPARQL UPDATE 的回退）
   */
  private async executeN3PatchInternal(
    resourceUrl: string,
    deleteTriples: string[],
    insertTriples: string[],
    wherePatterns: string[] = []
  ): Promise<any[]> {
    const patchUrl = isDirectoryResourceUrl(resourceUrl)
      ? directoryMetadataResourceUrl(resourceUrl)
      : resourceUrl;
    const patch = this.tripleBuilder.buildN3Patch(deleteTriples, insertTriples, wherePatterns);

    const { response, result, lastError } = await this.retryWithBackoff<any[]>(async () => {
      let res = await this.fetchFn(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'text/n3' },
        body: patch
      });

      // Resource not found, create it and retry
      if (res.status === 404) {
        const isContainerMeta = patchUrl.endsWith('/.meta');
        const createTarget = isContainerMeta ? patchUrl.slice(0, -'.meta'.length) : patchUrl;
        const createHeaders: Record<string, string> = isContainerMeta
          ? {
              'Content-Type': 'text/turtle',
              'Link': '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"',
              'If-None-Match': '*',
            }
          : { 'Content-Type': 'text/turtle' };
        const createRes = await this.fetchFn(createTarget, {
          method: 'PUT',
          headers: createHeaders,
          body: ''
        });
        if (!createRes.ok && createRes.status !== 409 && createRes.status !== 412) {
          throw new Error(`Failed to create resource ${createTarget}: ${createRes.status} ${createRes.statusText}`);
        }
        res = await this.fetchFn(patchUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'text/n3' },
          body: patch
        });
      }

      if (res.ok) {
        await this.sparqlExecutor.invalidateHttpCache(patchUrl);
        return {
          response: res,
          result: [{ success: true, source: patchUrl, status: res.status, via: 'n3' }],
          shouldRetry: false
        };
      }

      const shouldRetry = res.status >= 500 || res.status === 409;
      return { response: res, shouldRetry };
    });

    if (result) {
      return result;
    }

    throw await this.buildPatchError(response, lastError, 'N3 PATCH');
  }

  private formatTerm(term: any): string {
    if (!term) return '';
    if (term.termType === 'NamedNode') return `<${term.value}>`;
    if (term.termType === 'BlankNode') return `_:${term.value}`;
    if (term.termType === 'Literal') {
      // Robust escaping for N-Triples/Turtle
      const escaped = String(term.value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r');
        
      const quoted = `"${escaped}"`;
      if (term.language) return `${quoted}@${term.language}`;
      if (term.datatype && term.datatype.value) {
        if (term.datatype.value === 'http://www.w3.org/2001/XMLSchema#integer' || term.datatype.value.endsWith('#integer')) {
          return term.value;
        }
        if (term.datatype.value !== 'http://www.w3.org/2001/XMLSchema#string') {
          return `${quoted}^^<${term.datatype.value}>`;
        }
      }
      return quoted;
    }
    return String(term.value ?? term);
  }

  private async fetchRecursiveTriplesToDelete(
    subject: string,
    table: PodTable,
    resourceUrl: string,
    visited = new Set<string>(),
    directoryContainerUrl?: string,
  ): Promise<string[]> {
    if (visited.has(subject)) return [];
    visited.add(subject);

    const query = `SELECT ?p ?o WHERE { <${subject}> ?p ?o . }`;
    const bindings = await this.sparqlExecutor.queryBindings(query, resourceUrl) as QueryBinding[];
    
    const triples: string[] = [];
    const childSubjects: string[] = [];

    bindings.forEach((binding) => {
      const p = binding.get('p') as QueryTerm | null;
      const o = binding.get('o') as QueryTerm | null;
      
      if (!p || !o) return;

      if (
        directoryContainerUrl &&
        typeof p.value === 'string' &&
        isServerManagedContainerMetadataTriple(
          directoryContainerUrl,
          subject,
          p.value,
          o.termType === 'NamedNode' ? o.value : undefined,
        )
      ) {
        return;
      }

      triples.push(`<${subject}> ${this.formatTerm(p)} ${this.formatTerm(o)} .`);

      if (o.termType === 'NamedNode') {
         // Check against table schema to see if this is an inline column
         const pVal = p.value;
         for (const [, col] of Object.entries((table as any).columns)) {
            const predicate = this.tripleBuilder.getPredicateUri(col as any, table);
            // Check if column is inline
            const isInline = (col as any).dataType === 'object' || (col as any).dataType === 'json' ||
                     ((col as any).dataType === 'array' && ((col as any).elementType === 'object' || (col as any).options?.baseType === 'object'));

            if (predicate === pVal && isInline && typeof o.value === 'string') {
               childSubjects.push(o.value);
            }
         }
      }
    });
    
    for (const childSubject of childSubjects) {
      const childTriples = await this.fetchRecursiveTriplesToDelete(
        childSubject,
        table,
        resourceUrl,
        visited,
        directoryContainerUrl,
      );
      triples.push(...childTriples);
    }

    return triples;
  }

  private async fetchExistingObjects(
    resourceUrl: string,
    subject: string,
    predicate: string
  ): Promise<string[]> {
    const query = `SELECT ?o WHERE { <${subject}> <${predicate}> ?o . }`;
    const bindings = await this.sparqlExecutor.queryBindings(query, resourceUrl) as QueryBinding[];

    return bindings
      .map((binding) => {
        const o = binding.get?.('o');
        return this.formatTerm(o);
      })
      .filter((val): val is string => !!val);
  }

  private async fetchInverseSubjects(
    resourceUrl: string,
    object: string,
    predicate: string
  ): Promise<string[]> {
    const query = `SELECT ?s WHERE { ?s <${predicate}> <${object}> . }`;
    const rows = await this.sparqlExecutor.queryContainer(resourceUrl, { type: 'SELECT', query });

    return rows.map((row: any) => row.s ?? row['?s']).filter(Boolean) as string[];
  }
}
