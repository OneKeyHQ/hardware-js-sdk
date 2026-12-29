import { ProtocolV2SequenceCursor } from './sequence-cursor';
import { ProtocolV2LinkError } from './errors';
import { ProtocolV2Session, getErrorMessage } from './session';
import { PROTOCOL_V2_DEFAULT_RESPONSE_TIMEOUT_MS } from '../../constants';

import type { MessageFromOneKey, TransportCallOptions } from '../../types';
import type { ProtocolV2CallContext, ProtocolV2Schemas, ProtocolV2SessionOptions } from './session';

export type ProtocolV2LinkErrorClassification = 'link-fatal' | 'recoverable';

export interface ProtocolV2LinkAdapter {
  router: number;
  maxFrameBytes?: number;
  generation: number;
  prepareCall(context: ProtocolV2CallContext): Promise<void> | void;
  writeFrame(frame: Uint8Array, context: ProtocolV2CallContext): Promise<void>;
  readFrame(context: ProtocolV2CallContext): Promise<Uint8Array>;
  reset(reason: string): Promise<void> | void;
  logger?: ProtocolV2SessionOptions['logger'];
  logPrefix?: string;
  createTimeoutError?: ProtocolV2SessionOptions['createTimeoutError'];
}

export type ProtocolV2LinkManagerOptions<Key> = {
  getSchemas: () => ProtocolV2Schemas;
  classifyError: (error: unknown) => ProtocolV2LinkErrorClassification;
  onLinkInvalidated?: (key: Key, reason: string) => Promise<void> | void;
  normalizeKey?: (key: Key) => Key;
};

type ProtocolV2Link<Key> = {
  key: Key;
  adapter: ProtocolV2LinkAdapter;
  session: ProtocolV2Session;
  state: {
    invalidatedReason?: string;
  };
};

export class ProtocolV2LinkManager<Key> {
  private readonly links = new Map<Key, ProtocolV2Link<Key>>();

  private readonly sequences = new Map<Key, ProtocolV2SequenceCursor>();

  private readonly callQueues = new Map<Key, Promise<unknown>>();

  private readonly generations = new Map<Key, number>();

  private readonly invalidationReasons = new Map<Key, { generation: number; reason: string }>();

  private readonly invalidations = new Map<Key, Promise<void>>();

  private readonly options: ProtocolV2LinkManagerOptions<Key>;

  constructor(options: ProtocolV2LinkManagerOptions<Key>) {
    this.options = options;
  }

  private normalizeLookupKey(key: Key): Key {
    return this.options.normalizeKey ? this.options.normalizeKey(key) : key;
  }

  call(
    key: Key,
    createAdapter: () => ProtocolV2LinkAdapter,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ): Promise<MessageFromOneKey> {
    const lookupKey = this.normalizeLookupKey(key);
    const generation = this.generations.get(lookupKey) ?? 0;
    const previousQueue = this.callQueues.get(lookupKey);
    if (options?.signal?.aborted) {
      return Promise.reject(
        new ProtocolV2LinkError('aborted', `Protocol V2 call aborted before queueing for ${name}`)
      );
    }
    if (options?.dropWhenBusy && previousQueue) {
      return Promise.reject(
        new ProtocolV2LinkError('busy', `Protocol V2 call dropped because device is busy: ${name}`)
      );
    }
    const timeoutMs =
      options?.timeoutMs && options.timeoutMs > 0
        ? options.timeoutMs
        : PROTOCOL_V2_DEFAULT_RESPONSE_TIMEOUT_MS;
    const queuedAt = Date.now();
    let queueTimeout: ReturnType<typeof setTimeout> | undefined;
    let queueTimeoutError: Error | undefined;
    let queueAbortError: Error | undefined;
    const signal = options?.signal;
    let onAbortWhileQueued: (() => void) | undefined;
    const cleanupQueueWaiters = () => {
      if (queueTimeout) {
        clearTimeout(queueTimeout);
        queueTimeout = undefined;
      }
      if (signal && onAbortWhileQueued) {
        signal.removeEventListener('abort', onAbortWhileQueued);
        onAbortWhileQueued = undefined;
      }
    };
    const timeoutWhileQueued = new Promise<never>((_, reject) => {
      queueTimeout = setTimeout(() => {
        queueTimeout = undefined;
        queueTimeoutError = this.createQueuedCallTimeoutError(lookupKey, name, timeoutMs);
        cleanupQueueWaiters();
        reject(queueTimeoutError);
      }, timeoutMs);
      if (signal) {
        onAbortWhileQueued = () => {
          queueAbortError = new ProtocolV2LinkError(
            'aborted',
            `Protocol V2 call aborted while queued for ${name}`
          );
          cleanupQueueWaiters();
          reject(queueAbortError);
        };
        signal.addEventListener('abort', onAbortWhileQueued, { once: true });
      }
    });
    const run = () => {
      cleanupQueueWaiters();
      if (queueAbortError || signal?.aborted) {
        throw (
          queueAbortError ??
          new ProtocolV2LinkError('aborted', `Protocol V2 call aborted before dispatch for ${name}`)
        );
      }
      if (queueTimeoutError) {
        throw queueTimeoutError;
      }
      this.assertCallGeneration(lookupKey, generation);
      if (options?.deadlineAt !== undefined && options.deadlineAt <= Date.now()) {
        throw this.createQueuedCallTimeoutError(lookupKey, name, timeoutMs);
      }
      const remainingTimeoutMs = previousQueue ? timeoutMs - (Date.now() - queuedAt) : timeoutMs;
      if (remainingTimeoutMs <= 0) {
        throw this.createQueuedCallTimeoutError(lookupKey, name, timeoutMs);
      }
      return this.executeCall(key, lookupKey, createAdapter, name, data, {
        ...options,
        timeoutMs: remainingTimeoutMs,
      });
    };
    const previous = previousQueue ?? Promise.resolve();
    const execution = previous.then(run, run);
    const result = Promise.race([execution, timeoutWhileQueued]);
    const queue = execution.catch(() => undefined);
    this.callQueues.set(lookupKey, queue);
    execution
      .then(
        () => this.clearSettledCallQueue(lookupKey, queue),
        () => this.clearSettledCallQueue(lookupKey, queue)
      )
      .catch(() => undefined);
    return result;
  }

  sendFlowControl(
    key: Key,
    createAdapter: () => ProtocolV2LinkAdapter,
    name: string,
    data: Record<string, unknown>
  ): Promise<MessageFromOneKey> {
    const lookupKey = this.normalizeLookupKey(key);
    const generation = this.generations.get(lookupKey) ?? 0;
    this.assertCallGeneration(lookupKey, generation);
    return this.getOrCreateLink(key, lookupKey, createAdapter).session.sendFlowControl(name, data);
  }

  async invalidateLink(key: Key, reason: string): Promise<void> {
    const lookupKey = this.normalizeLookupKey(key);
    await this.invalidateLinkByLookupKey(lookupKey, reason);
  }

  private async invalidateLinkByLookupKey(lookupKey: Key, reason: string): Promise<void> {
    const generation = (this.generations.get(lookupKey) ?? 0) + 1;
    this.generations.set(lookupKey, generation);
    this.invalidationReasons.set(lookupKey, { generation, reason });

    const pendingInvalidation = this.invalidations.get(lookupKey);
    const link = this.links.get(lookupKey);
    if (!link) {
      await pendingInvalidation;
      return;
    }

    this.links.delete(lookupKey);
    link.state.invalidatedReason = reason;
    const invalidation = (async () => {
      await pendingInvalidation?.catch(() => undefined);
      await link.adapter.reset(reason);
      await this.options.onLinkInvalidated?.(link.key, reason);
    })();
    this.invalidations.set(lookupKey, invalidation);

    try {
      await invalidation;
    } finally {
      if (this.invalidations.get(lookupKey) === invalidation) {
        this.invalidations.delete(lookupKey);
      }
    }
  }

  async invalidateAllLinks(reason: string): Promise<void> {
    const lookupKeys = new Set([
      ...this.links.keys(),
      ...this.callQueues.keys(),
      ...this.invalidations.keys(),
    ]);
    await Promise.all(
      Array.from(lookupKeys, lookupKey => this.invalidateLinkByLookupKey(lookupKey, reason))
    );
  }

  async dispose(reason: string): Promise<void> {
    await this.invalidateAllLinks(reason);
    this.sequences.clear();
    this.callQueues.clear();
    this.invalidations.clear();
  }

  private getOrCreateLink(
    originalKey: Key,
    lookupKey: Key,
    createAdapter: () => ProtocolV2LinkAdapter
  ): ProtocolV2Link<Key> {
    const existing = this.links.get(lookupKey);
    if (existing) return existing;

    const adapter = createAdapter();
    const state: ProtocolV2Link<Key>['state'] = {};
    const assertLinkActive = () => {
      if (state.invalidatedReason) {
        throw new Error(state.invalidatedReason);
      }
    };
    let sequenceCursor = this.sequences.get(lookupKey);
    if (!sequenceCursor) {
      sequenceCursor = new ProtocolV2SequenceCursor();
      this.sequences.set(lookupKey, sequenceCursor);
    }
    const session = new ProtocolV2Session({
      schemas: this.options.getSchemas(),
      router: adapter.router,
      maxFrameBytes: adapter.maxFrameBytes,
      generation: adapter.generation,
      sequenceCursor,
      prepareCall: async context => {
        assertLinkActive();
        await adapter.prepareCall(context);
        assertLinkActive();
      },
      writeFrame: async (frame, context) => {
        assertLinkActive();
        await adapter.writeFrame(frame, context);
        assertLinkActive();
      },
      readFrame: async context => {
        assertLinkActive();
        const frame = await adapter.readFrame(context);
        assertLinkActive();
        return frame;
      },
      logger: adapter.logger,
      logPrefix: adapter.logPrefix,
      createTimeoutError: adapter.createTimeoutError,
    });
    const link: ProtocolV2Link<Key> = { key: originalKey, adapter, session, state };
    this.links.set(lookupKey, link);
    return link;
  }

  private async executeCall(
    originalKey: Key,
    lookupKey: Key,
    createAdapter: () => ProtocolV2LinkAdapter,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ): Promise<MessageFromOneKey> {
    try {
      return await this.getOrCreateLink(originalKey, lookupKey, createAdapter).session.call(
        name,
        data,
        options
      );
    } catch (error) {
      const isNonFatalQueueControlError =
        error instanceof ProtocolV2LinkError && (error.code === 'aborted' || error.code === 'busy');
      if (!isNonFatalQueueControlError && this.options.classifyError(error) === 'link-fatal') {
        const errorMessage = getErrorMessage(error) || 'unknown error';
        await this.invalidateLinkByLookupKey(
          lookupKey,
          `Protocol V2 link-fatal error: ${errorMessage}`
        );
      }
      throw error;
    }
  }

  private clearSettledCallQueue(lookupKey: Key, queue: Promise<unknown>) {
    if (this.callQueues.get(lookupKey) === queue) {
      this.callQueues.delete(lookupKey);
    }
  }

  private createQueuedCallTimeoutError(lookupKey: Key, name: string, timeoutMs: number): Error {
    const adapterTimeoutError = this.links.get(lookupKey)?.adapter.createTimeoutError;
    return adapterTimeoutError
      ? adapterTimeoutError(name, timeoutMs)
      : new ProtocolV2LinkError(
          'response-timeout',
          `Protocol V2 call timeout after ${timeoutMs}ms while queued for ${name}`
        );
  }

  private assertCallGeneration(lookupKey: Key, generation: number) {
    const currentGeneration = this.generations.get(lookupKey) ?? 0;
    if (currentGeneration === generation) return;

    const invalidation = this.invalidationReasons.get(lookupKey);
    const reason =
      invalidation?.generation === currentGeneration
        ? invalidation.reason
        : 'Protocol V2 link generation changed';
    throw new ProtocolV2LinkError('generation', reason);
  }
}
