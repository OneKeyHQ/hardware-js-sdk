import { Buffer } from 'buffer';
import {
  HardwareErrorCode,
  createHwkError,
  isHardwareErrorCode,
  rehydrateElectronBleErrors,
} from '@onekeyfe/hwk-adapter-core';
import {
  type TrezorDebugLogLevel,
  type TrezorDebugLogger,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-connector';

import { TREZOR_BLE_CONNECT_PROFILE, TREZOR_BLE_MATCH, TREZOR_BLE_VENDOR } from './bleProfile';

import type { ThirdPartyBleApi, ThirdPartyBleDeviceInfo } from '@onekeyfe/hwk-desktop-noble-ble';

export interface TrezorElectronBleTransportOptions {
  /** The IPC bridge exposed by the main process (typically `window.desktopApi.trezorBle`). */
  bridge?: ThirdPartyBleApi;
  logger?: TrezorDebugLogger;
}

const DEFAULT_WRITE_TIMEOUT_MS = 10_000;

const disconnectError = (message: string): Error =>
  Object.assign(new Error(message), { code: HardwareErrorCode.DeviceDisconnected });

const notConnectedError = (id: string): Error =>
  disconnectError(`Trezor Electron BLE device is not connected: ${id}`);

const abortError = (signal: AbortSignal): Error => {
  const { reason } = signal as AbortSignal & { reason?: unknown };
  if (reason instanceof Error || isHardwareErrorCode((reason as { code?: unknown } | null)?.code)) {
    return reason as Error;
  }
  return createHwkError({
    code: HardwareErrorCode.UserAborted,
    message: typeof reason === 'string' && reason ? reason : 'Trezor BLE operation aborted',
  });
};

const resolveBridge = (options?: TrezorElectronBleTransportOptions): ThirdPartyBleApi => {
  if (options?.bridge) return options.bridge;
  const win =
    typeof window !== 'undefined'
      ? (window as unknown as { desktopApi?: { trezorBle?: ThirdPartyBleApi } })
      : undefined;
  const bridge = win?.desktopApi?.trezorBle;
  if (!bridge) {
    throw createHwkError({
      code: HardwareErrorCode.BridgeNotFound,
      message:
        'TrezorElectronBleTransport: no bridge found — pass `bridge` or expose `window.desktopApi.trezorBle` from your Electron preload script',
    });
  }
  return bridge;
};

interface PendingRead {
  resolve(data: Uint8Array): void;
  reject(error: Error): void;
}

/**
 * Renderer-side wrapper around the main process's BLE handler. Buffers
 * notifications into a per-device read queue so callers can `read()`
 * sequentially without missing chunks that arrive between reads.
 */
export class TrezorElectronBleTransport {
  private readonly _bridge: ThirdPartyBleApi;

  private readonly _connected = new Set<string>();

  private readonly _connecting = new Map<string, { cancelled: boolean }>();

  private readonly _readQueues = new Map<string, Uint8Array[]>();

  private readonly _pendingReads = new Map<string, PendingRead[]>();

  private readonly _disconnectHandlers = new Map<string, Set<() => void>>();

  private _disposeNotificationListener?: () => void;

  private _disposeDisconnectListener?: () => void;

  private readonly _logger?: TrezorElectronBleTransportOptions['logger'];

  constructor(options: TrezorElectronBleTransportOptions = {}) {
    this._bridge = rehydrateElectronBleErrors(resolveBridge(options));
    this._logger = options.logger;
    this._wireGlobalListeners();
  }

  async scan(durationMs?: number): Promise<ThirdPartyBleDeviceInfo[]> {
    // `match` is applied in JS after an unfiltered radio scan, not as a native
    // scan filter: a native service-UUID filter drops a Safe 7's ADV packets on
    // Windows, since its UUID lives in the scan response, not the ADV packet.
    try {
      return await this._bridge.scan({
        vendor: TREZOR_BLE_VENDOR,
        match: TREZOR_BLE_MATCH,
        durationMs,
      });
    } catch (error) {
      this._log('warn', 'ble.renderer.scan.error', {
        error: String(error),
      });
      throw error;
    }
  }

  async stopScan(): Promise<void> {
    await this._bridge.stopScan(TREZOR_BLE_VENDOR);
  }

  /** Abandon the in-flight connect/pairing in the main process. */
  async cancelPairing(connectId?: string): Promise<void> {
    const ids = new Set(
      [...this._connecting.keys(), ...this._connected].filter(
        id => connectId === undefined || id === connectId
      )
    );
    for (const id of ids) {
      const claim = this._connecting.get(id);
      if (claim) claim.cancelled = true;
    }
    await Promise.all(
      Array.from(ids, async id => {
        const queue = this._readQueues.get(id);
        await this._bridge.cancelPairing({ vendor: TREZOR_BLE_VENDOR, id });
        if (queue && this._readQueues.get(id) === queue) this._handleDeviceDisconnected(id);
      })
    );
    if (connectId === undefined) await this.stopScan();
  }

  async connect(connectId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError(signal);
    if (this._connected.has(connectId)) return;
    // The shared handler holds no vendor defaults: every GATT uuid and the
    // padded-write framing travel with the call.
    const claim = { cancelled: false };
    this._connecting.set(connectId, claim);
    const assertActive = () => {
      if (signal?.aborted) throw abortError(signal);
      if (claim.cancelled) {
        throw createHwkError({
          code: HardwareErrorCode.BlePairingCancelled,
          message: 'Trezor BLE pairing cancelled',
        });
      }
    };
    const connectWork = (async () => {
      try {
        await this._bridge.connect(connectId, TREZOR_BLE_CONNECT_PROFILE);
        try {
          assertActive();
          await this._bridge.subscribe(connectId);
          assertActive();
        } catch (error) {
          // Main already owns the link; reject late completion without closing a newer link.
          if (!this._connected.has(connectId) && this._connecting.get(connectId) === claim) {
            await this._bridge.disconnect(connectId).catch(() => undefined);
          }
          throw error;
        }
        this._connected.add(connectId);
        this._readQueues.set(connectId, []);
        this._pendingReads.set(connectId, []);
      } finally {
        if (this._connecting.get(connectId) === claim) this._connecting.delete(connectId);
      }
    })();
    if (!signal) return connectWork;
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        claim.cancelled = true;
        void this._bridge
          .cancelPairing({ vendor: TREZOR_BLE_VENDOR, id: connectId })
          .catch(() => undefined);
        void connectWork.catch(() => undefined);
        reject(abortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([connectWork, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** @internal A late failure must not close a replacement link under the same id. */
  createLinkCloser(connectId: string): () => Promise<void> {
    const queue = this._readQueues.get(connectId);
    return async () => {
      if (queue && this._readQueues.get(connectId) === queue) await this.disconnect(connectId);
    };
  }

  async disconnect(connectId: string): Promise<void> {
    this._connected.delete(connectId);
    this._failPendingReads(connectId, notConnectedError(connectId));
    this._readQueues.delete(connectId);
    try {
      await this._bridge.unsubscribe(connectId);
    } catch (error) {
      this._log('warn', 'unsubscribe.error', { connectId, error: String(error) });
    }
    // Unsubscribe can finish after a new link has already subscribed.
    if (!this._connected.has(connectId)) await this._bridge.disconnect(connectId);
  }

  async write(
    connectId: string,
    data: Uint8Array,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_WRITE_TIMEOUT_MS
  ): Promise<void> {
    if (!this._connected.has(connectId)) throw notConnectedError(connectId);
    if (signal?.aborted) throw abortError(signal);
    const writePromise = this._bridge.write(connectId, Buffer.from(data).toString('hex'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => stop(abortError(signal!));
    let stop!: (error: Error) => void;
    const raced = new Promise<never>((_, reject) => {
      stop = error => {
        void writePromise.catch(() => undefined);
        reject(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timeoutErr = createHwkError({
          code: HardwareErrorCode.OperationTimeout,
          message: `Trezor Electron BLE write timed out after ${timeoutMs}ms`,
          origin: 'transport',
        });
        timer = setTimeout(() => stop(timeoutErr), timeoutMs);
      }
    });
    try {
      await Promise.race([writePromise, raced]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async read(connectId: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!this._connected.has(connectId)) throw notConnectedError(connectId);
    if (signal?.aborted) throw abortError(signal);
    const queue = this._readQueues.get(connectId);
    if (queue && queue.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      return queue.shift()!;
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const pending = this._pendingReads.get(connectId);
      if (!pending) {
        reject(notConnectedError(connectId));
        return;
      }
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () =>
        finish(() => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
          reject(abortError(signal!));
        });
      const entry: PendingRead = {
        resolve: data => finish(() => resolve(data)),
        reject: error => finish(() => reject(error)),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.push(entry);
    });
  }

  onDisconnect(connectId: string, handler: () => void): () => void {
    const handlers = this._disconnectHandlers.get(connectId) ?? new Set<() => void>();
    handlers.add(handler);
    this._disconnectHandlers.set(connectId, handlers);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this._disconnectHandlers.delete(connectId);
      }
    };
  }

  /** Tear down global listeners — called by the connector's `reset()`. */
  reset(): void {
    const activeIds = new Set([...this._connecting.keys(), ...this._connected]);
    this._disposeNotificationListener?.();
    this._disposeDisconnectListener?.();
    this._disposeNotificationListener = undefined;
    this._disposeDisconnectListener = undefined;
    for (const handlers of this._disconnectHandlers.values()) handlers.clear();
    this._disconnectHandlers.clear();
    for (const claim of this._connecting.values()) claim.cancelled = true;
    this._connecting.clear();
    for (const id of this._connected) this._failPendingReads(id, notConnectedError(id));
    this._connected.clear();
    this._readQueues.clear();
    this._pendingReads.clear();
    for (const id of activeIds) {
      void this._bridge.cancelPairing?.({ vendor: TREZOR_BLE_VENDOR, id })?.catch(() => undefined);
    }
  }

  private _wireGlobalListeners(): void {
    this._disposeNotificationListener = this._bridge.onNotification((id, hex) => {
      const data = new Uint8Array(Buffer.from(hex, 'hex'));
      const pending = this._pendingReads.get(id);
      if (pending && pending.length > 0) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        pending.shift()!.resolve(data);
        return;
      }
      const queue = this._readQueues.get(id);
      if (queue) queue.push(data);
    });
    this._disposeDisconnectListener = this._bridge.onDeviceDisconnected(id => {
      this._handleDeviceDisconnected(id);
    });
  }

  private _handleDeviceDisconnected(id: string): void {
    this._connected.delete(id);
    this._failPendingReads(id, disconnectError(`Trezor BLE device disconnected: ${id}`));
    this._readQueues.delete(id);
    this._disconnectHandlers.get(id)?.forEach(handler => {
      try {
        handler();
      } catch (error) {
        this._log('error', 'disconnect.handler.threw', { id, error: String(error) });
      }
    });
  }

  private _failPendingReads(connectId: string, error: Error): void {
    const pending = this._pendingReads.get(connectId);
    if (!pending) return;
    for (const item of pending) item.reject(error);
    this._pendingReads.delete(connectId);
  }

  private _log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>): void {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-electron-ble', event, data });
    if (!entry) return;

    this._logger?.(entry);
  }
}

export function createTrezorElectronBleTransport(
  options?: TrezorElectronBleTransportOptions
): TrezorElectronBleTransport {
  return new TrezorElectronBleTransport(options);
}
