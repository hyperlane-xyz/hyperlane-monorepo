import type { Logger } from 'pino';

import { IRegistry, RegistryType } from '@hyperlane-xyz/registry';
import { LazyAsync } from '@hyperlane-xyz/utils';

import { IWatcher } from './watcherService.js';

const FILE_URI_PREFIX_REGEX = /^file:\/\//;

export class RegistryService {
  private lastRefresh = 0;
  private isWatcherActive = false;
  private readonly registry = new LazyAsync(async () => {
    this.lastRefresh = Date.now();
    try {
      return await this.getRegistry();
    } catch (err) {
      this.logger.error({ err }, 'Registry refresh failed');
      throw err;
    }
  });

  constructor(
    private readonly getRegistry: () => Promise<IRegistry>,
    private readonly refreshInterval: number,
    private readonly logger: Logger,
    private readonly fileRegistryWatcher?: IWatcher,
  ) {}

  async initialize() {
    const registry = await this.registry.get();
    this.lastRefresh = Date.now();
    this.startWatching(registry);
  }

  private getFileSystemRegistryUri(registry: IRegistry): string | null {
    if (registry.type === RegistryType.FileSystem) {
      return registry.uri;
    }

    if (
      registry.type === RegistryType.Merged &&
      'registries' in registry &&
      Array.isArray(registry.registries)
    ) {
      // Return the first FileSystem registry within a MergedRegistry
      // TODO: Add support for multiple File registries when needed
      const fsRegistry = registry.registries.find(
        (r: IRegistry) => r.type === RegistryType.FileSystem,
      );
      return fsRegistry?.uri ?? null;
    }

    return null;
  }

  private startWatching(registry: IRegistry) {
    if (!this.fileRegistryWatcher) {
      this.logger.debug('No watcher found. Skipping');
      return;
    }
    const fsUri = this.getFileSystemRegistryUri(registry);
    if (!fsUri) return;

    const watchPath = fsUri.replace(FILE_URI_PREFIX_REGEX, '');

    try {
      this.isWatcherActive = true;
      this.fileRegistryWatcher.watch(
        watchPath,
        () => this.registry.reset(),
        (err) => {
          this.isWatcherActive = false;
          this.logger.warn(
            { err, path: watchPath },
            'Watcher error, falling back to polling',
          );
        },
      );
      this.logger.info({ path: watchPath }, 'Watching registry for changes');
    } catch (err) {
      this.isWatcherActive = false;
      this.logger.warn(
        { err, path: watchPath },
        'Failed to watch registry, falling back to polling',
      );
    }
  }

  getCurrentRegistry(): Promise<IRegistry> {
    // Only expire a completed load. Concurrent readers share the pending one.
    if (
      !this.isWatcherActive &&
      this.registry.isInitialized() &&
      Date.now() - this.lastRefresh > this.refreshInterval
    ) {
      this.registry.reset();
    }
    return this.registry.get();
  }

  async withRegistry<T>(
    operation: (registry: IRegistry) => Promise<T>,
  ): Promise<T> {
    const registry = await this.getCurrentRegistry();
    return operation(registry);
  }

  stop() {
    if (this.fileRegistryWatcher) this.fileRegistryWatcher.stop();
  }
}
