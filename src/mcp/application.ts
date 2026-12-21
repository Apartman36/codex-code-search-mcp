import type { AppConfig } from '../config/config.js';
import { loadConfig } from '../config/config.js';
import { IndexingService } from '../indexing/indexer.js';
import type { Logger } from '../logging/logger.js';
import { createLogger } from '../logging/logger.js';
import { SearchService } from '../search/search-service.js';
import { LanceGenerationStore } from '../storage/index.js';
import { WatcherManager } from './watcher-manager.js';

export interface ApplicationServices {
  config: AppConfig;
  logger: Logger;
  store: LanceGenerationStore;
  indexing: IndexingService;
  search: SearchService;
  watchers: WatcherManager;
}

export interface CreateApplicationOptions {
  config?: AppConfig;
  logger?: Logger;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  loadDotEnv?: boolean;
}

/**
 * Creates one process-local service graph. The store is initialized before the
 * graph is returned so neither CLI commands nor MCP handlers observe a
 * half-created registry.
 */
export async function createApplication(options: CreateApplicationOptions = {}): Promise<ApplicationServices> {
  const config = options.config ?? loadConfig({
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.loadDotEnv === undefined ? {} : { loadDotEnv: options.loadDotEnv })
  });
  const logger = options.logger ?? createLogger(config.logLevel);
  const store = new LanceGenerationStore({ dataDir: config.dataDir }, logger);
  await store.initialize();
  const indexing = new IndexingService(store, config, logger);
  const search = new SearchService(store, config, logger);
  const watchers = new WatcherManager(config, store, indexing, logger);
  return { config, logger, store, indexing, search, watchers };
}
