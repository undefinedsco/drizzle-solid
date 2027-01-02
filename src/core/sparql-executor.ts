// SPARQL query executor using Comunica Solid
import { SPARQLQuery } from '../types/sparql-types';
import {
  getConfiguredSparqlEngineFactory,
  type SPARQLQueryEngine,
  type SPARQLQueryEngineFactory,
} from './sparql-engine';

export interface SPARQLExecutorConfig {
  sources: string[];
  fetch?: typeof fetch;
  logging?: boolean;
  createQueryEngine?: SPARQLQueryEngineFactory;
}

type QuerySourceType = 'auto' | 'sparql';
type ComunicaSource = string | { type: 'sparql'; value: string };
type BindingLike = Record<string, unknown> & {
  forEach?: (callback: (value: unknown, key: unknown) => void) => void;
  entries?: () => Iterable<[unknown, unknown]>;
  keys?: () => Iterable<unknown>;
  get?: (key: unknown) => unknown;
};
type QueryResultRow = Record<string, unknown>;
type QueryFailureRow = QueryResultRow & { success?: boolean; error?: string };
type ComunicaTermLike = {
  termType?: string;
  value?: unknown;
  datatype?: { value?: unknown };
};
type SPARQLJSONBindingValue = {
  type?: string;
  value?: unknown;
  datatype?: string;
};
type SPARQLJSONResult = {
  boolean?: boolean;
  results?: {
    bindings?: Array<Record<string, SPARQLJSONBindingValue>>;
  };
};

/** Servers and proxies commonly refuse request lines over 8 KiB; longer queries are posted. */
const MAX_QUERY_URL_LENGTH = 6_000;

export class ComunicaSPARQLExecutor {
  protected sources: string[];
  protected fetchFn: typeof fetch;
  protected logging: boolean;
  private createQueryEngine: SPARQLQueryEngineFactory;
  private engine: SPARQLQueryEngine | null = null;

  constructor(config: SPARQLExecutorConfig) {
    this.sources = [...config.sources];
    this.fetchFn = this.createSafeFetch(config.fetch || fetch);
    this.logging = config.logging || false;
    this.createQueryEngine = getConfiguredSparqlEngineFactory(config.createQueryEngine);
  }

  private formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private createSourceRef(sourceUrl: string, sourceType: QuerySourceType = 'auto'): ComunicaSource {
    if (sourceType === 'sparql') {
      return { type: 'sparql', value: sourceUrl };
    }

    return sourceUrl;
  }

  // 创建安全的 fetch 函数，修复 Comunica 的 HTTP 处理问题
  private createSafeFetch(originalFetch: typeof fetch): typeof fetch {
    return async (url: string | URL | Request, options?: RequestInit) => {
      try {
        const response = await originalFetch(url, options);
        
        // 创建一个完全安全的响应对象
        const safeHeaders = new Map<string, string>();
        
        // 安全地复制所有 headers
        if (response.headers) {
          response.headers.forEach((value, key) => {
            safeHeaders.set(key.toLowerCase(), value || '');
          });
        }
        
        // 创建安全的 Headers 对象
        const safeFetchHeaders = {
          get: (name: string) => {
            const key = name.toLowerCase();
            return safeHeaders.get(key) || null;
          },
          has: (name: string) => {
            const key = name.toLowerCase();
            return safeHeaders.has(key);
          },
          forEach: (callback: (value: string, key: string) => void) => {
            safeHeaders.forEach((value, key) => callback(value, key));
          },
          entries: () => safeHeaders.entries(),
          keys: () => safeHeaders.keys(),
          values: () => safeHeaders.values(),
          [Symbol.iterator]: () => safeHeaders.entries(),
          // 添加 includes 方法，这是 Comunica 需要的
          includes: (searchString: string) => {
            if (!searchString) return false;
            for (const [key, value] of Array.from(safeHeaders.entries())) {
              if (key.toLowerCase().includes(searchString.toLowerCase()) || 
                  value.toLowerCase().includes(searchString.toLowerCase())) {
                return true;
              }
            }
            return false;
          }
        };
        
        // 创建安全的响应对象
        const safeResponse = {
          ...response,
          headers: safeFetchHeaders,
          // 确保所有可能被 Comunica 访问的属性都存在
          status: response.status || 200,
          statusText: response.statusText || 'OK',
          ok: response.ok !== undefined ? response.ok : true,
          url: response.url || (typeof url === 'string' ? url : url.toString()),
          type: response.type || 'basic',
          redirected: response.redirected || false,
          // 添加可能被 Comunica 访问的其他属性
          body: response.body,
          bodyUsed: response.bodyUsed || false,
          // 确保 headers 也有 includes 方法（以防直接访问）
          includes: (searchString: string) => {
            if (!searchString) return false;
            for (const [key, value] of Array.from(safeHeaders.entries())) {
              if (key.toLowerCase().includes(searchString.toLowerCase()) || 
                  value.toLowerCase().includes(searchString.toLowerCase())) {
                return true;
              }
            }
            return false;
          },
          // 安全的方法包装
          text: async () => {
            try {
              return await response.text();
            } catch (error: unknown) {
              if (this.logging) {
                console.warn('[SafeFetch] Text parsing failed:', this.formatError(error));
              }
              return '';
            }
          },
          json: async () => {
            try {
              return await response.json();
            } catch (error: unknown) {
              if (this.logging) {
                console.warn('[SafeFetch] JSON parsing failed:', this.formatError(error));
              }
              return {};
            }
          },
          clone: () => {
            try {
              return this.createSafeFetch(originalFetch)(url, options);
            } catch (error: unknown) {
              if (this.logging) {
                console.warn('[SafeFetch] Clone failed:', this.formatError(error));
              }
              return safeResponse;
            }
          }
        };
        
        return safeResponse as unknown as Response;
      } catch (error: unknown) {
        if (this.logging) {
          console.error('[SafeFetch] Error:', this.formatError(error));
        }
        throw error;
      }
    };
  }

  // Initialize Comunica engine
  private async initEngine(): Promise<SPARQLQueryEngine> {
    if (!this.engine) {
      this.engine = await this.createQueryEngine();
    }
    return this.engine;
  }

  // Execute SPARQL query
  async executeQuery(sparqlQuery: SPARQLQuery): Promise<unknown[]> {
    try {
      const engine = await this.initEngine();
      
      // Log query if logging is enabled
      if (this.logging) {
        console.log(`[Comunica] Executing ${sparqlQuery.type} query:`, sparqlQuery.query);
      }
      
      if (sparqlQuery.type === 'SELECT') {
        return await this.executeSelectInternal(sparqlQuery, engine);
      } else if (sparqlQuery.type === 'ASK') {
        return await this.executeAskInternal(sparqlQuery, engine);
      } else if (['INSERT', 'UPDATE', 'DELETE'].includes(sparqlQuery.type)) {
        return await this.executeUpdate(sparqlQuery, engine);
      } else {
        throw new Error(`Unsupported query type: ${sparqlQuery.type}`);
      }
    } catch (error: unknown) {
      console.error('SPARQL query execution failed:', this.formatError(error));
      throw error;
    }
  }

  // Execute SELECT query directly - 简化版本，使用完整的 SPARQL 查询处理
  async executeSelect(query: string): Promise<unknown[]> {
    try {
      if (this.logging) {
        console.log('[SPARQL] Executing SELECT query with full processing');
      }
      
      // 使用完整的 SPARQL 查询处理
      const sparqlQuery: SPARQLQuery = {
        type: 'SELECT',
        query: query.trim()
      };

      // 使用第一个数据源执行查询
      const sourceUrl = this.sources[0];
      if (!sourceUrl) {
        throw new Error('No data sources configured');
      }

      if (this.logging) {
        console.log('[SPARQL] Query object:', sparqlQuery);
        console.log('[SPARQL] Source URL:', sourceUrl);
      }

      return await this.executeQueryWithSource(sparqlQuery, sourceUrl);
    } catch (error: unknown) {
      if (this.logging) {
        console.error('[Simple] SELECT query execution failed:', this.formatError(error));
      }
      throw error;
    }
  }

  // Execute raw bindings query
  async queryBindings(query: string, sourceUrl: string): Promise<unknown[]> {
    const engine = await this.initEngine();
    const bindingsStream = await engine.queryBindings(query, {
      sources: [sourceUrl] as [string, ...string[]],
      fetch: this.fetchFn
    });
    return await bindingsStream.toArray();
  }

  // Execute SELECT query
  private async executeSelectInternal(sparqlQuery: SPARQLQuery, engine: SPARQLQueryEngine): Promise<QueryResultRow[]> {
    try {
      // 确保有有效的 sources
      if (this.sources.length === 0) {
        throw new Error('No sources configured for SPARQL query');
      }
      
      const bindingsStream = await engine.queryBindings(sparqlQuery.query, {
        sources: this.sources as [string, ...string[]],
        fetch: this.fetchFn,
        // 添加额外的配置来避免 HTTP 处理问题
        httpTimeout: 30000,
        httpRetryCount: 1,
        httpRetryDelay: 1000
      });
      
      const bindings = await bindingsStream.toArray();

      return bindings.map((binding) => {
        const typedBinding = binding as BindingLike;
        const result: QueryResultRow = {};

        const assignValue = (key: unknown, value: unknown) => {
          const keyName = this.extractBindingKeyName(key);
          if (!keyName) {
            return;
          }
          result[keyName] = this.convertComunicaTerm(value);
        };

        if (typedBinding && typeof typedBinding.forEach === 'function') {
          typedBinding.forEach((value: unknown, key: unknown) => assignValue(key, value));
        } else if (typedBinding && typeof typedBinding.entries === 'function') {
          for (const [key, value] of typedBinding.entries()) {
            assignValue(key, value);
          }
        } else {
          for (const key in typedBinding) {
            if (Object.prototype.hasOwnProperty.call(typedBinding, key)) {
              assignValue(key, typedBinding[key]);
            }
          }
        }

        return result;
      });
    } catch (error: unknown) {
      console.error('SELECT query failed:', this.formatError(error));
      throw error;
    }
  }

  // Execute ASK query
  private async executeAskInternal(sparqlQuery: SPARQLQuery, engine: SPARQLQueryEngine): Promise<Array<{ result: boolean }>> {
    try {
      if (this.logging) {
        console.log(`[Comunica] Executing ASK query:`, sparqlQuery.query);
      }
      
      // 确保有有效的 sources
      if (this.sources.length === 0) {
        throw new Error('No sources configured for SPARQL query');
      }
      
      const result = await engine.queryBoolean(sparqlQuery.query, {
        sources: this.sources as [string, ...string[]],
        fetch: this.fetchFn,
        httpTimeout: 30000,
        httpRetryCount: 1,
        httpRetryDelay: 1000
      });
      
      return [{ result }];
    } catch (error: unknown) {
      console.error('ASK query failed:', this.formatError(error));
      throw error;
    }
  }

  // Execute UPDATE query (INSERT/UPDATE/DELETE) - 改进版本处理409冲突
  private async executeUpdate(sparqlQuery: SPARQLQuery, engine: SPARQLQueryEngine): Promise<QueryFailureRow[]> {
    try {
      if (this.logging) {
        console.log(`[Simple] Executing ${sparqlQuery.type} query:`, sparqlQuery.query);
      }
      
      const results: QueryFailureRow[] = [];
      
      for (const source of this.sources) {
        try {
          // 支持所有类型的 UPDATE 查询，包括复杂的 DELETE WHERE
          if (this.logging) {
            console.log(`[Comunica] Executing UPDATE query on ${source}:`, sparqlQuery.query.substring(0, 100) + '...');
          }
          
          // 先尝试获取资源的 ETag（如果存在）
          let etag = null;
          try {
            const getResponse = await this.fetchFn(source, {
              method: 'HEAD',
              headers: { 'Accept': 'text/turtle' }
            });
            if (getResponse.ok) {
              etag = getResponse.headers.get('ETag');
              if (this.logging && etag) {
                console.log(`[UPDATE] Got ETag for ${source}: ${etag}`);
              }
            }
          } catch (headError) {
            // HEAD 请求失败不影响主要操作
            if (this.logging) {
              console.log(`[UPDATE] HEAD request failed for ${source}, continuing without ETag`);
            }
          }
          
          // 构建请求头
          const headers: Record<string, string> = {
            'Content-Type': 'application/sparql-update',
            'If-Match': etag ?? '*'
          };

          const performPatch = async (customHeaders: Record<string, string>) => {
            return this.fetchFn(source, {
              method: 'PATCH',
              headers: customHeaders,
              body: sparqlQuery.query
            });
          };

          const response = await performPatch(headers);
          
          if (response.ok) {
            results.push({ success: true, source, status: response.status });
            await this.invalidateCache(engine, source);
          } else if (response.status === 409 || response.status === 412) {
            // 409 冲突 - 尝试多种重试策略
            if (this.logging) {
              console.log(`[UPDATE] ${response.status} conflict for ${source}, trying multiple retry strategies`);
            }
            
            let retrySuccess = false;

            // 如果是 412，优先尝试重新获取最新的 ETag
            if (response.status === 412) {
              try {
                const latestHead = await this.fetchFn(source, {
                  method: 'HEAD',
                  headers: { 'Accept': 'text/turtle' }
                });

                if (latestHead.ok) {
                  const latestEtag = latestHead.headers.get('ETag');
                  if (latestEtag) {
                    const retryHeaders = {
                      ...headers,
                      'If-Match': latestEtag
                    };

                    const retryWithEtag = await performPatch(retryHeaders);
                    if (retryWithEtag.ok) {
                      results.push({
                        success: true,
                        source,
                        status: retryWithEtag.status,
                        retried: true,
                        strategy: 'refreshed-etag'
                      });
                      await this.invalidateCache(engine, source);
                      retrySuccess = true;
                    }
                  }
                }
              } catch (retryEtagError) {
                if (this.logging) {
                  console.log(`[UPDATE] Retry with refreshed ETag failed:`, retryEtagError);
                }
              }
            }
            
            // 策略1: 不使用 ETag 重试
            if (!retrySuccess) {
              try {
                const retryResponse1 = await performPatch({
                  'Content-Type': 'application/sparql-update'
                });
                
                if (retryResponse1.ok) {
                  results.push({ success: true, source, status: retryResponse1.status, retried: true, strategy: 'no-etag' });
                  await this.invalidateCache(engine, source);
                  retrySuccess = true;
                }
              } catch (retry1Error) {
                if (this.logging) {
                  console.log(`[UPDATE] Retry strategy 1 failed:`, retry1Error);
                }
              }
            }
            
            // 策略2: 如果策略1失败，尝试使用 PUT 方法（某些服务器支持）
            if (!retrySuccess) {
              try {
                // 先获取当前资源内容
                const getResponse = await this.fetchFn(source, {
                  method: 'GET',
                  headers: { 'Accept': 'text/turtle' }
                });
                
                if (getResponse.ok) {
                  // 使用 PUT 替换整个资源
                  const retryResponse2 = await this.fetchFn(source, {
                    method: 'PUT',
                    headers: {
                      'Content-Type': 'application/sparql-update'
                    },
                    body: sparqlQuery.query
                  });
                  
                  if (retryResponse2.ok) {
                    results.push({ success: true, source, status: retryResponse2.status, retried: true, strategy: 'put-method' });
                    await this.invalidateCache(engine, source);
                    retrySuccess = true;
                  }
                }
              } catch (retry2Error) {
                if (this.logging) {
                  console.log(`[UPDATE] Retry strategy 2 failed:`, retry2Error);
                }
              }
            }
            
            // 如果所有重试策略都失败
            if (!retrySuccess) {
              const errorText = await response.text();
              results.push({ 
                success: false, 
                source, 
                error: `All retry strategies failed: ${response.status} ${response.statusText}`, 
                details: errorText 
              });
            }
          } else {
            const errorText = await response.text();
            results.push({ success: false, source, error: `${response.status} ${response.statusText}`, details: errorText });
          }
        } catch (error: unknown) {
          results.push({ success: false, source, error: this.formatError(error) });
        }
      }
      
      return results;
    } catch (error: unknown) {
      console.error('UPDATE query failed:', this.formatError(error));
      throw error;
    }
  }

  public async invalidateHttpCache(url?: string): Promise<void> {
    if (this.engine) {
      await this.invalidateCache(this.engine, url);
      // Also try clearing all cache as fallback
      await this.invalidateCache(this.engine, undefined);
    }
  }

  private async invalidateCache(engine: SPARQLQueryEngine, source: string | undefined): Promise<void> {
    const invalidate = (engine as unknown as { invalidateHttpCache?: (url?: string) => Promise<void> }).invalidateHttpCache;
    if (typeof invalidate === 'function') {
      try {
        await invalidate.call(engine, source);
      } catch (error: unknown) {
        if (this.logging) {
          console.warn(`[UPDATE] Failed to invalidate cache for ${source}:`, this.formatError(error));
        }
      }
    }
  }



  private extractBindingKeyName(key: unknown): string | null {
    if (key === null || key === undefined) {
      return null;
    }

    if (typeof key === 'string') {
      return key;
    }

    if (typeof key === 'object') {
      const candidate = key as { value?: unknown; termType?: string };
      if (candidate && typeof candidate.value === 'string') {
        return candidate.value;
      }
      if (candidate && candidate.termType === 'Variable' && typeof candidate.value === 'string') {
        return candidate.value;
      }
    }

    if (typeof key === 'symbol') {
      return key.description ?? key.toString();
    }

    return String(key);
  }

  // Convert Comunica term to JavaScript value
  private convertComunicaTerm(term: unknown): unknown {
    if (!term) return null;
    const typedTerm = term as ComunicaTermLike;
    
    switch (typedTerm.termType) {
      case 'NamedNode':
        return typedTerm.value;
      case 'Literal':
        // Handle typed literals
        if (typedTerm.datatype && typedTerm.datatype.value) {
          const datatypeIri = typedTerm.datatype.value;
          if (typeof datatypeIri === 'string') {
            if (datatypeIri.includes('#integer') || datatypeIri.includes('#int')) {
              return parseInt(String(typedTerm.value), 10);
            } else if (datatypeIri.includes('#decimal') || datatypeIri.includes('#double') || datatypeIri.includes('#float')) {
              return Number.parseFloat(String(typedTerm.value));
            } else if (datatypeIri.includes('#boolean')) {
              return typedTerm.value === 'true';
            } else if (datatypeIri.includes('#dateTime')) {
              return new Date(String(typedTerm.value));
            } else if (datatypeIri.includes('#json')) {
              try {
                return JSON.parse(String(typedTerm.value));
            } catch (error: unknown) {
              console.warn('Failed to parse JSON value:', typedTerm.value, this.formatError(error));
              return typedTerm.value;
            }
            } else if (datatypeIri.includes('#jsonArray') || datatypeIri.includes('solid/terms#jsonArray')) {
              try {
                const parsed = JSON.parse(String(typedTerm.value));
                if (!Array.isArray(parsed)) {
                  console.warn('Expected array but got:', typeof parsed, parsed);
                  return [parsed]; // 包装为数组
                }
                return parsed;
              } catch (error: unknown) {
                console.warn('Failed to parse JSON Array value:', typedTerm.value, this.formatError(error));
                return [typedTerm.value]; // 失败时包装为数组
              }
            }
          }
        }
        return typedTerm.value;
      case 'BlankNode':
        return `_:${String(typedTerm.value)}`;
      default:
        return typedTerm.value;
    }
  }

  // Query specific container
  async queryContainer(containerUrl: string, customQuery?: SPARQLQuery): Promise<unknown[]> {
    const absoluteContainerUrl = containerUrl && containerUrl.startsWith('http') 
      ? containerUrl 
      : `${this.sources[0]}${containerUrl || ''}`;
    
    let sparqlQuery: SPARQLQuery;
    
    if (customQuery) {
      sparqlQuery = customQuery;
    } else {
      const query = `
        SELECT ?subject ?predicate ?object WHERE {
          ?subject ?predicate ?object .
          FILTER(STRSTARTS(STR(?subject), "${absoluteContainerUrl}"))
        }
      `;
      
      sparqlQuery = {
        type: 'SELECT',
        query: query,
      };
    }
    
    return this.executeQueryWithSource(sparqlQuery, absoluteContainerUrl);
  }

  // Execute query with specific source
  async executeQueryWithSource(
    sparqlQuery: SPARQLQuery,
    sourceUrl: string,
    sourceType: QuerySourceType = 'auto'
  ): Promise<unknown[]> {
    try {
      if (
        sourceType === 'sparql' &&
        (sparqlQuery.type === 'SELECT' || sparqlQuery.type === 'ASK')
      ) {
        return await this.executeDirectSparqlQuery(sparqlQuery, sourceUrl);
      }

      const engine = await this.initEngine();
      const sourceRef = this.createSourceRef(sourceUrl, sourceType);
      
      if (this.logging) {
        console.log(`[Comunica] Executing ${sparqlQuery.type} query on ${sourceUrl}:`, sparqlQuery.query);
        console.log(`[Debug] sparqlQuery object:`, JSON.stringify(sparqlQuery, null, 2));
      }
      
      if (sparqlQuery.type === 'SELECT') {
        const bindingsStream = await engine.queryBindings(sparqlQuery.query, {
          sources: [sourceRef] as [ComunicaSource, ...ComunicaSource[]],
          fetch: this.fetchFn
        });
        
        const bindings = await bindingsStream.toArray();
        const results = bindings.map((binding) => {
          const typedBinding = binding as BindingLike;
          const result: QueryResultRow = {};
          
          // 调试：打印 binding 对象结构
          if (this.logging && bindings.indexOf(binding) === 0) {
            console.log('[Debug] Binding object:', typedBinding);
            console.log('[Debug] Binding type:', typeof typedBinding);
            console.log('[Debug] Binding constructor:', typedBinding.constructor?.name);
            console.log('[Debug] Binding keys:', Object.keys(typedBinding));
            console.log('[Debug] Has entries method:', typeof typedBinding.entries);
            console.log('[Debug] Has keys method:', typeof typedBinding.keys);
            console.log('[Debug] Has get method:', typeof typedBinding.get);
          }
          
          // 处理不同版本的 Comunica binding 对象
          if (typedBinding.entries && typeof typedBinding.entries === 'function') {
            // 新版本 Comunica
            try {
              for (const [key, value] of typedBinding.entries()) {
                const keyName = this.extractBindingKeyName(key);
                if (keyName) {
                  result[keyName] = this.convertComunicaTerm(value);
                }
              }
            } catch (error: unknown) {
              console.warn('[Warning] binding.entries() failed:', this.formatError(error));
              // 回退到其他方法
            }
          } else if (typedBinding.keys && typeof typedBinding.keys === 'function' && typeof typedBinding.get === 'function') {
            // 旧版本 Comunica - 这是我们当前的情况
            try {
              for (const variable of typedBinding.keys()) {
                const term = typedBinding.get(variable);
                if (term) {
                  // 正确提取变量名和值
                  const varName = this.extractBindingKeyName(variable);
                  if (!varName) {
                    continue;
                  }
                  const termValue = this.convertComunicaTerm(term);
                  result[varName] = termValue;
                  
                  // 调试第一个绑定的详细信息
                  if (this.logging && bindings.indexOf(binding) === 0) {
                    console.log(`[Debug] Variable: ${varName}, Term: ${termValue}`);
                    console.log(`[Debug] Variable object:`, variable);
                    console.log(`[Debug] Term object:`, term);
                  }
                }
              }
            } catch (error: unknown) {
              console.warn('[Warning] binding.keys()/get() failed:', this.formatError(error));
            }
          }
          
          // 如果上面的方法都失败了，尝试直接遍历
          if (Object.keys(result).length === 0) {
            for (const key in typedBinding) {
              if (Object.prototype.hasOwnProperty.call(typedBinding, key) && key !== 'type' && key !== 'size') {
                const value = typedBinding[key];
                if (value) {
                  const keyName = this.extractBindingKeyName(key);
                  if (keyName) {
                    result[keyName] = this.convertComunicaTerm(value);
                  }
                }
              }
            }
          }
          
          return result;
        });
        
        if (this.logging) {
          console.log(`[Comunica] ${sparqlQuery.type} query results:`, results);
        }
        return results;
      } else if (sparqlQuery.type === 'ASK') {
        const result = await engine.queryBoolean(sparqlQuery.query, {
          sources: [sourceRef] as [ComunicaSource, ...ComunicaSource[]],
          fetch: this.fetchFn
        });
        
        if (this.logging) {
          console.log(`[Comunica] ${sparqlQuery.type} query result:`, result);
        }
        return [{ result }];
      } else {
        // For UPDATE queries, use the improved executeUpdate method
        // Temporarily set sources to just this one source
        const originalSources = this.sources;
        this.sources = [sourceUrl];
        
        try {
          const results = await this.executeUpdate(sparqlQuery, engine);
          
          // Check if operation was successful
          const failures = results.filter((row) => !row.success);
          if (failures.length > 0) {
            const firstError = failures[0];
            const errorMessage = (firstError && firstError.error) ? firstError.error : 'UPDATE operation failed';
            throw new Error(errorMessage);
          }
          
          if (this.logging) {
            console.log(`[Comunica] ${sparqlQuery.type} operation completed successfully`);
          }
          
          return results;
        } finally {
          // Restore original sources
          this.sources = originalSources;
        }
      }
    } catch (error: unknown) {
      if (this.logging) {
        console.error('[Comunica] Query execution failed:', this.formatError(error));
      }
      throw error;
    }
  }

  private async executeDirectSparqlQuery(
    sparqlQuery: SPARQLQuery,
    sourceUrl: string
  ): Promise<unknown[]> {
    const endpoint = new URL(sourceUrl);
    endpoint.searchParams.set('query', sparqlQuery.query);
    const response = endpoint.href.length <= MAX_QUERY_URL_LENGTH
      ? await this.fetchFn(endpoint, {
          headers: {
            Accept: 'application/sparql-results+json'
          }
        })
      : await this.fetchFn(new URL(sourceUrl), {
          method: 'POST',
          headers: {
            Accept: 'application/sparql-results+json',
            'Content-Type': 'application/sparql-query'
          },
          body: sparqlQuery.query
        });

    if (!response.ok) {
      const responseBody = (await response.text()).trim();
      const detail = responseBody ? `: ${responseBody.slice(0, 500)}` : '';
      throw new Error(`SPARQL endpoint returned HTTP ${response.status}${detail}`);
    }

    const payload = await response.json() as SPARQLJSONResult;
    if (sparqlQuery.type === 'ASK') {
      return [{ result: payload.boolean === true }];
    }

    const bindings = payload.results?.bindings;
    if (!Array.isArray(bindings)) {
      return [];
    }

    return bindings.map((binding) => {
      const result: QueryResultRow = {};
      for (const [key, value] of Object.entries(binding)) {
        if (!value || typeof value !== 'object') {
          continue;
        }

        const term: ComunicaTermLike = value.type === 'uri'
          ? { termType: 'NamedNode', value: value.value }
          : value.type === 'bnode'
            ? { termType: 'BlankNode', value: value.value }
            : {
                termType: 'Literal',
                value: value.value,
                datatype: value.datatype ? { value: value.datatype } : undefined
              };
        result[key] = this.convertComunicaTerm(term);
      }
      return result;
    });
  }

  // Add data source
  addSource(source: string): void {
    if (!this.sources.includes(source)) {
      this.sources.push(source);
    }
  }

  // Remove data source
  removeSource(source: string): void {
    const index = this.sources.indexOf(source);
    if (index > -1) {
      this.sources.splice(index, 1);
    }
  }

  // Get all sources
  getSources(): string[] {
    return [...this.sources];
  }
}

// 为了向后兼容，保留旧的类名别名
export const SolidSPARQLExecutor = ComunicaSPARQLExecutor;
