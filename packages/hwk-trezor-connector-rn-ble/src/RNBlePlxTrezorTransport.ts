import { HardwareErrorCode, createHwkError, isHardwareErrorCode } from '@onekeyfe/hwk-adapter-core';
import {
  TREZOR_BLE_UUIDS,
  isTrezorBleServiceUuid,
  resolveTrezorBleConnectId,
} from '@onekeyfe/hwk-trezor-adapter';
import {
  type TrezorDebugLogLevel,
  type TrezorDebugLogger,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-connector';

import { base64ToBytes, bytesToBase64 } from './base64';

import type {
  TrezorBleDescriptor,
  TrezorBleTransport,
  TrezorConnectedDevice,
} from '@onekeyfe/hwk-trezor-adapter';

const disconnectError = (message: string): Error =>
  createHwkError({ code: HardwareErrorCode.DeviceDisconnected, message });

const connectFailedError = (message: string): Error =>
  createHwkError({ code: HardwareErrorCode.BleConnectFailed, message });

// react-native-ble-plx BleErrorCode values this transport tells apart.
const BLE_PLX_ERROR = {
  operationCancelled: 2,
  operationTimedOut: 3,
  deviceDisconnected: 201,
  deviceNotFound: 204,
  deviceMtuChangeFailed: 206,
} as const;

type BlePlxDevice = {
  id: string;
  name?: string | null;
  localName?: string | null;
  serviceUUIDs?: string[] | null;
  manufacturerData?: string | null;
  rssi?: number | null;
  mtu?: number;
  isConnected?(): Promise<boolean>;
  connect(): Promise<BlePlxDevice>;
  connect(options?: Record<string, unknown>): Promise<BlePlxDevice>;
  cancelConnection(): Promise<BlePlxDevice>;
  discoverAllServicesAndCharacteristics(): Promise<BlePlxDevice | void>;
  characteristicsForService?(serviceUUID: string): Promise<BlePlxCharacteristic[]>;
  requestMTU?(mtu: number): Promise<BlePlxDevice>;
};

type BlePlxCharacteristic = {
  uuid?: string;
  deviceID?: string;
  value?: string | null;
  writeWithResponse?(valueBase64: string, transactionId?: string): Promise<unknown>;
  writeWithoutResponse?(valueBase64: string, transactionId?: string): Promise<unknown>;
  monitor?(
    listener: (error: unknown, characteristic: BlePlxCharacteristic | null) => void
  ): BlePlxSubscription;
};

type BlePlxSubscription = {
  remove(): void;
};

type BlePlxManager = {
  startDeviceScan(
    serviceUUIDs: string[] | null,
    options: Record<string, unknown> | null,
    listener: (error: unknown, scannedDevice: BlePlxDevice | null) => void
  ): void;
  stopDeviceScan(): void;
  devices?(deviceIdentifiers: string[]): Promise<BlePlxDevice[]>;
  connectedDevices?(serviceUUIDs: string[]): Promise<BlePlxDevice[]>;
  connectToDevice(id: string, options?: Record<string, unknown>): Promise<BlePlxDevice>;
  cancelDeviceConnection(id: string): Promise<BlePlxDevice>;
  writeCharacteristicWithResponseForDevice(
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    valueBase64: string,
    transactionId?: string
  ): Promise<unknown>;
  writeCharacteristicWithoutResponseForDevice?(
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    valueBase64: string,
    transactionId?: string
  ): Promise<unknown>;
  monitorCharacteristicForDevice(
    deviceId: string,
    serviceUUID: string,
    characteristicUUID: string,
    listener: (error: unknown, characteristic: BlePlxCharacteristic | null) => void,
    transactionId?: string
  ): BlePlxSubscription;
  onDeviceDisconnected?(
    deviceId: string,
    listener: (error: unknown, device: BlePlxDevice | null) => void
  ): BlePlxSubscription;
  cancelTransaction?(transactionId: string): Promise<void>;
  setLogLevel?(logLevel: string): Promise<string | void>;
  logLevel?(): Promise<string>;
  onStateChange?(listener: (state: string) => void, emitCurrentState?: boolean): BlePlxSubscription;
  destroy(): void;
};

type BleManagerConstructor = new () => BlePlxManager;

type ConnectedDeviceRecord = {
  device: BlePlxDevice;
  writeCharacteristic?: BlePlxCharacteristic;
  subscriptions: BlePlxSubscription[];
};

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_EXCHANGE_TIMEOUT_MS = 10_000;
const RECONNECT_BACKOFF_MS = 300;
const TREZOR_BLE_PACKET_SIZE = 244;
const PAIRING_PROBE = asciiToBytes('Proof of connection');
// Snapshot-scan model (mirrors the Electron noble handler): drop a device from
// the snapshot once it hasn't re-advertised within the TTL, and stop the
// continuous scan after this idle window with no `scan()` poll.
const TREZOR_BLE_DEVICE_TTL_MS = 5_000;
const TREZOR_BLE_SCAN_IDLE_STOP_MS = 10_000;
const BLE_POWERED_ON_TIMEOUT_MS = 1_000;

// Wait for the BLE manager to reach `PoweredOn` before scanning/connecting. iOS
// creates a BleManager in `Unknown` state and settles to `PoweredOn`
// asynchronously; scanning during `Unknown` throws errorCode 103 ("BluetoothLE
// is in unknown state"). Mirrors OneKey's hd-transport-react-native
// `subscribeBleOn`. No-op when already PoweredOn or when the manager (e.g. a
// test mock) has no onStateChange.
function waitForPoweredOn(manager: BlePlxManager, ms = BLE_POWERED_ON_TIMEOUT_MS): Promise<void> {
  if (!manager.onStateChange) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const disposers: Array<() => void> = [];
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      disposers.forEach(d => d());
      fn();
    };
    let lastState: string | undefined;
    const subscription = manager.onStateChange!(state => {
      lastState = state;
      if (state === 'PoweredOn') finish(resolve);
    }, true);
    disposers.push(() => subscription.remove());
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            createHwkError({
              code:
                lastState === 'Unsupported'
                  ? HardwareErrorCode.TransportNotAvailable
                  : HardwareErrorCode.DevicePermissionDenied,
              message: `BluetoothLE did not reach PoweredOn state (last: ${
                lastState ?? 'unknown'
              })`,
              params: {
                ...(lastState === 'Unauthorized'
                  ? { permissionDeniedReason: 'permissionDenied' }
                  : {}),
                ...(lastState === 'PoweredOff'
                  ? { permissionDeniedReason: 'bluetoothTurnedOff' }
                  : {}),
                bluetoothState: lastState,
              },
            })
          )
        ),
      ms
    );
    disposers.push(() => clearTimeout(timer));
    (timer as { unref?: () => void }).unref?.();
  });
}

export interface RNBlePlxTrezorTransportOptions {
  manager?: BlePlxManager;
  /** Whether reset() should call manager.destroy(). Defaults to false for injected managers. */
  ownsManager?: boolean;
  connectTimeoutMs?: number;
  logger?: TrezorDebugLogger;
}

export class RNBlePlxTrezorTransport implements TrezorBleTransport {
  private readonly _manager: BlePlxManager;

  private readonly _ownsManager: boolean;

  private readonly _connectTimeoutMs: number;

  private readonly _logger?: NonNullable<RNBlePlxTrezorTransportOptions['logger']>;

  // Continuous-scan snapshot state (mirrors the Electron noble handler).
  private readonly _discovered = new Map<string, TrezorBleDescriptor>();

  private readonly _lastSeen = new Map<string, number>();

  private _scanning = false;

  private _idleStopTimer?: ReturnType<typeof setTimeout>;

  private _nextConnectGeneration = 0;

  private readonly _connectGenerations = new Map<string, number>();

  private _transactionSeq = 0;

  private readonly _connectedDevices = new Map<string, ConnectedDeviceRecord>();

  private readonly _disconnectHandlers = new Map<string, Set<() => void>>();

  private readonly _pendingNotifications = new Map<string, Uint8Array[]>();

  private readonly _pendingReaders = new Map<
    string,
    Array<{
      resolve: (data: Uint8Array) => void;
      reject: (error: unknown) => void;
      cleanup: () => void;
    }>
  >();

  constructor(options: RNBlePlxTrezorTransportOptions & { manager: BlePlxManager }) {
    this._manager = options.manager;
    this._ownsManager = options.ownsManager ?? false;
    this._connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this._logger = options.logger;
  }

  static async create(options?: RNBlePlxTrezorTransportOptions): Promise<RNBlePlxTrezorTransport> {
    if (options?.manager) {
      return new RNBlePlxTrezorTransport({
        ...options,
        manager: options.manager,
        ownsManager: options.ownsManager ?? false,
      });
    }

    const { BleManager } = (await import('react-native-ble-plx')) as {
      BleManager: BleManagerConstructor;
    };
    return new RNBlePlxTrezorTransport({
      ...options,
      manager: new BleManager(),
      ownsManager: options?.ownsManager ?? false,
    });
  }

  // Lazily start one persistent scan and return the current snapshot
  // immediately (mirrors the Electron noble handler); each poll re-arms the
  // idle-stop. The app's poll loop is shared with Electron and assumes this
  // incremental-snapshot model rather than a blocking one-shot.
  async scan(): Promise<TrezorBleDescriptor[]> {
    await this._startContinuousScan();
    this._armIdleStop();
    return this._snapshot();
  }

  private async _startContinuousScan(): Promise<void> {
    if (this._scanning) return;
    this._scanning = true;
    try {
      // Wait for PoweredOn first: a fresh/reset iOS manager is in `Unknown`
      // state and startDeviceScan would immediately error with code 103.
      await waitForPoweredOn(this._manager);
      // No OS-level UUID filter (ble-plx's Android filter misses Trezor's
      // 128-bit service UUID); scan all and match the UUID in JS.
      // allowDuplicates=true keeps advertisements flowing so gone devices age out.
      this._manager.startDeviceScan(null, { allowDuplicates: true }, (error, scannedDevice) => {
        if (error) {
          this._scanning = false;
          this._manager.stopDeviceScan();
          this._log('error', 'ble.scan.error', { error: errorToLog(error) });
          return;
        }
        if (!scannedDevice || !advertisesTrezorService(scannedDevice)) return;
        const descriptor = this._deviceToDescriptor(scannedDevice);
        const connectId = resolveTrezorBleConnectId(descriptor);
        if (connectId) {
          this._discovered.set(connectId, descriptor);
          this._lastSeen.set(connectId, Date.now());
        }
      });
    } catch (error) {
      this._scanning = false;
      this._log('warn', 'ble.scan.start.error', { error: errorToLog(error) });
    }
  }

  /** Current in-range devices, dropping any that aged past the liveness TTL. */
  private _snapshot(): TrezorBleDescriptor[] {
    const now = Date.now();
    const result: TrezorBleDescriptor[] = [];
    for (const [connectId, descriptor] of this._discovered) {
      if (now - (this._lastSeen.get(connectId) ?? 0) > TREZOR_BLE_DEVICE_TTL_MS) {
        this._discovered.delete(connectId);
        this._lastSeen.delete(connectId);
        continue;
      }
      result.push(descriptor);
    }
    return result;
  }

  private _armIdleStop(): void {
    this._clearIdleStop();
    this._idleStopTimer = setTimeout(() => {
      this._stopContinuousScan();
    }, TREZOR_BLE_SCAN_IDLE_STOP_MS);
    // Don't let the idle timer keep a Node test process alive; no-op on RN.
    (this._idleStopTimer as { unref?: () => void }).unref?.();
  }

  private _clearIdleStop(): void {
    if (this._idleStopTimer) {
      clearTimeout(this._idleStopTimer);
      this._idleStopTimer = undefined;
    }
  }

  /** Stop scanning but keep the discovered cache (used before connect). */
  private _pauseScan(): void {
    this._clearIdleStop();
    if (!this._scanning) return;
    this._scanning = false;
    this._manager.stopDeviceScan();
  }

  /** Stop scanning and forget discovered devices (idle timeout / teardown). */
  private _stopContinuousScan(): void {
    this._pauseScan();
    this._discovered.clear();
    this._lastSeen.clear();
  }

  private _assertConnectCurrent(connectId: string, generation: number, signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError(signal);
    if (this._connectGenerations.get(connectId) !== generation) {
      throw disconnectError('Trezor BLE connection changed during connect');
    }
  }

  async connect(connectId: string, signal?: AbortSignal): Promise<TrezorConnectedDevice> {
    if (signal?.aborted) throw abortError(signal);
    this._log('info', 'ble.connect.start', { connectId, timeoutMs: this._connectTimeoutMs });
    const generation = ++this._nextConnectGeneration;
    this._connectGenerations.set(connectId, generation);
    const previous = this._connectedDevices.get(connectId);
    let record: ConnectedDeviceRecord | undefined;
    let nativeConnectStarted = false;
    try {
      // Pause the scan before connecting (keep the cache); avoids racing it.
      this._pauseScan();
      // A reset/recreated iOS manager may still be `Unknown` here; wait so we
      // don't connect on an unpowered stack.
      await raceSignal(waitForPoweredOn(this._manager), signal);
      await resolveAfter(300, signal);
      this._assertConnectCurrent(connectId, generation, signal);
      nativeConnectStarted = true;
      const connected = await this._connectWithMtu(connectId, generation, signal);
      this._log('info', 'ble.connect.connected', {
        connectId,
        mtu: connected.mtu,
        name: connected.name ?? connected.localName,
      });
      this._assertConnectCurrent(connectId, generation, signal);
      if (this._connectedDevices.get(connectId) !== previous) {
        throw disconnectError('Trezor BLE connection changed during connect');
      }
      if (previous) this._clearLink(connectId);
      record = { device: connected, subscriptions: [] };
      this._connectedDevices.set(connectId, record);
      await raceSignal(this._discoverAndTestCharacteristics(connectId, record), signal);
      this._assertConnectCurrent(connectId, generation, signal);
      this._log('info', 'ble.connect.pairingProbe.done', { connectId });
    } catch (error) {
      if (record && this._connectedDevices.get(connectId) === record) {
        await this.disconnect(connectId).catch(() => undefined);
      } else if (
        signal?.aborted &&
        nativeConnectStarted &&
        this._connectGenerations.get(connectId) === generation
      ) {
        await this._manager.cancelDeviceConnection(connectId).catch(() => undefined);
      }
      const normalizedError = signal?.aborted
        ? abortError(signal)
        : normalizeConnectError(connectId, error);
      this._log('error', 'ble.connect.error', {
        connectId,
        error: errorToLog(normalizedError),
        originalError: errorToLog(error),
      });
      throw normalizedError;
    }

    return {
      ...this._deviceToDescriptor(record.device),
      id: connectId,
    };
  }

  /** @internal A late init failure must not close a replacement link under the same id. */
  createLinkCloser(connectId: string): () => Promise<void> {
    const record = this._connectedDevices.get(connectId);
    return async () => {
      if (record && this._connectedDevices.get(connectId) === record) {
        await this.disconnect(connectId);
      }
    };
  }

  private _onDisconnected(connectId: string, record: ConnectedDeviceRecord, error?: Error): void {
    if (this._connectedDevices.get(connectId) !== record) return;
    this._log('warn', 'ble.disconnect.event', { connectId });
    this._clearLink(connectId, error);
    this._disconnectHandlers.get(connectId)?.forEach(handler => handler());
  }

  private _clearLink(
    connectId: string,
    reason: string | Error = `Trezor BLE device disconnected: ${connectId}`
  ): void {
    const record = this._connectedDevices.get(connectId);
    // Detach first: native remove() may itself trigger a final callback.
    this._connectedDevices.delete(connectId);
    this._rejectReaders(connectId, reason instanceof Error ? reason : disconnectError(reason));
    this._pendingNotifications.delete(connectId);
    record?.subscriptions.forEach(subscription => {
      try {
        subscription.remove();
      } catch (error) {
        this._log('warn', 'ble.disconnect.unsubscribe.error', {
          connectId,
          error: errorToLog(error),
        });
      }
    });
  }

  async disconnect(connectId: string): Promise<void> {
    this._log('info', 'ble.disconnect.start', { connectId });
    const record = this._connectedDevices.get(connectId);
    this._clearLink(connectId);
    try {
      if (record?.device.cancelConnection) {
        await record.device.cancelConnection();
      } else {
        await this._manager.cancelDeviceConnection(connectId);
      }
    } catch (error) {
      this._log('warn', 'ble.disconnect.cancelConnection.error', {
        connectId,
        error: errorToLog(error),
      });
      throw error;
    }
    this._log('info', 'ble.disconnect.done', { connectId });
  }

  async write(
    connectId: string,
    data: Uint8Array,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_EXCHANGE_TIMEOUT_MS
  ): Promise<void> {
    this._ensureConnected(connectId);
    if (signal?.aborted) throw abortError(signal);
    for (let offset = 0; offset < data.length; offset += TREZOR_BLE_PACKET_SIZE) {
      if (signal?.aborted) throw abortError(signal);
      const chunk = new Uint8Array(TREZOR_BLE_PACKET_SIZE);
      chunk.set(data.slice(offset, offset + TREZOR_BLE_PACKET_SIZE));
      const txId = this._transactionId(connectId, 'write');
      try {
        const onStop = () => {
          void this._manager.cancelTransaction?.(txId)?.catch(() => undefined);
        };
        await raceWrite(
          this._writeChunk(connectId, chunk, 'write', false, undefined, txId),
          signal,
          timeoutMs,
          onStop
        );
      } catch (error) {
        this._log('error', 'ble.write.error', { connectId, error: errorToLog(error) });
        if (signal?.aborted) throw abortError(signal);
        // Like the desktop BLE host: a failed GATT write mid-session is a lost link.
        if (isStandardHwkError(error)) throw error;
        throw createHwkError({
          code: HardwareErrorCode.DeviceDisconnected,
          message: `Trezor BLE write failed: ${connectId}`,
          params: { connectId, nativeError: nativeErrorFields(error) },
        });
      }
    }
  }

  private _queueRead(connectId: string, timeoutMs?: number, signal?: AbortSignal) {
    this._ensureConnected(connectId);
    if (signal?.aborted) return { response: Promise.reject(abortError(signal)) };
    const first = this._pendingNotifications.get(connectId)?.shift();
    if (first) return { response: Promise.resolve(first) };

    let cancel: ((error: unknown) => void) | undefined;
    const response = new Promise<Uint8Array>((resolve, reject) => {
      const readers = this._pendingReaders.get(connectId) ?? [];
      const timeout =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              this._log('error', 'ble.read.timeout', { connectId, timeoutMs });
              cancel?.(
                createHwkError({
                  code: HardwareErrorCode.OperationTimeout,
                  message: `Trezor BLE notify timeout after ${timeoutMs}ms`,
                  origin: 'transport',
                })
              );
            }, timeoutMs)
          : undefined;
      const onAbort = () => cancel?.(abortError(signal!));
      const cleanup = () => {
        if (timeout !== undefined) clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
      };

      const reader = {
        resolve,
        reject: (error: unknown) => {
          this._log('error', 'ble.read.reject', { connectId, error: errorToLog(error) });
          reject(error);
        },
        cleanup,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      readers.push(reader);
      this._pendingReaders.set(connectId, readers);
      cancel = error => {
        const index = readers.indexOf(reader);
        if (index < 0 || this._pendingReaders.get(connectId) !== readers) return;
        cleanup();
        readers.splice(index, 1);
        if (!readers.length) this._pendingReaders.delete(connectId);
        reject(error);
      };
    });
    return { response, cancel };
  }

  /** Defaults to 10s for direct callers; pass `timeoutMs = 0` for unbounded THP reads (#15026). */
  async read(
    connectId: string,
    timeoutMs = DEFAULT_EXCHANGE_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    return this._queueRead(connectId, timeoutMs, signal).response;
  }

  async exchange(
    connectId: string,
    data: Uint8Array,
    timeoutMs = DEFAULT_EXCHANGE_TIMEOUT_MS
  ): Promise<Uint8Array> {
    const { response, cancel } = this._queueRead(connectId, timeoutMs);
    // The read can reject before the native write settles. Still return its original result.
    void response.catch(() => undefined);
    try {
      await this.write(connectId, data, undefined, timeoutMs);
    } catch (error) {
      cancel?.(error);
      throw error;
    }
    return response;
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

  reset(): void {
    this._log('info', 'ble.reset.start', { ownsManager: this._ownsManager });
    this._nextConnectGeneration += 1;
    this._connectGenerations.clear();
    this._connectedDevices.forEach((_, id) => this._clearLink(id, 'Trezor BLE transport reset'));
    this._disconnectHandlers.clear();
    this._clearIdleStop();
    this._scanning = false;
    this._discovered.clear();
    this._lastSeen.clear();
    this._manager.stopDeviceScan();
    if (this._ownsManager) {
      this._manager.destroy();
    }
    this._log('info', 'ble.reset.done', { ownsManager: this._ownsManager });
  }

  private _deviceToDescriptor(device: BlePlxDevice): TrezorBleDescriptor {
    const name = device.localName ?? device.name ?? undefined;
    return {
      id: device.id,
      path: device.id,
      ...(name ? { name } : undefined),
      serviceUUIDs: device.serviceUUIDs,
    };
  }

  private _ensureConnected(connectId: string): void {
    if (!this._connectedDevices.get(connectId)?.writeCharacteristic) {
      throw disconnectError(`Trezor BLE device is not connected: ${connectId}`);
    }
  }

  private async _connectWithMtu(
    connectId: string,
    generation: number,
    signal?: AbortSignal
  ): Promise<BlePlxDevice> {
    // Request MTU 247 so 244-byte Trezor protocol frames fit (Android default
    // ATT MTU is 23). Matches Trezor Suite; on DeviceMTUChangeFailed we retry
    // without it below.
    const connectionOptions = {
      requestMTU: 247,
      timeout: this._connectTimeoutMs,
    };
    this._log('debug', 'ble.connect.flow.start', {
      connectId,
      connectionOptions,
      managerCapabilities: managerCapabilities(this._manager),
    });
    this._log('debug', 'ble.connect.devicesLookup.start', { connectId });
    const knownDevices = await this._manager.devices?.([connectId]).catch(error => {
      this._log('warn', 'ble.connect.devicesLookup.error', { connectId, error: errorToLog(error) });
      return [];
    });
    this._log('debug', 'ble.connect.devicesLookup.done', {
      connectId,
      count: knownDevices?.length ?? 0,
      devices: knownDevices?.map(device => deviceToLog(device)),
    });
    let device = knownDevices?.[0];

    if (!device) {
      this._log('debug', 'ble.connect.connectedDevicesLookup.start', {
        connectId,
        serviceUUID: TREZOR_BLE_UUIDS.service,
      });
      const connectedDevices = await this._manager
        .connectedDevices?.([TREZOR_BLE_UUIDS.service])
        .catch(error => {
          this._log('warn', 'ble.connect.connectedDevicesLookup.error', {
            connectId,
            error: errorToLog(error),
          });
          return [];
        });
      const matchingConnectedDevices =
        connectedDevices?.filter(candidate => candidate.id === connectId) ?? [];
      this._log('debug', 'ble.connect.connectedDevicesLookup.done', {
        connectId,
        count: matchingConnectedDevices.length,
        devices: matchingConnectedDevices.map(candidate => deviceToLog(candidate)),
      });
      [device] = matchingConnectedDevices;
    }

    if (!device) {
      const startedAt = Date.now();
      this._log('info', 'ble.connect.manager.start', { connectId, connectionOptions });
      try {
        device = await raceSignal(
          this._manager.connectToDevice(connectId, connectionOptions),
          signal
        );
        this._log('info', 'ble.connect.manager.done', {
          connectId,
          elapsedMs: Date.now() - startedAt,
          device: deviceToLog(device),
        });
      } catch (error) {
        this._log('error', 'ble.connect.manager.error', {
          connectId,
          elapsedMs: Date.now() - startedAt,
          error: errorToLog(error),
        });
        if (isMtuChangeFailure(error)) {
          this._log('warn', 'ble.connect.manager.mtuFallback', {
            connectId,
            error: errorToLog(error),
          });
          await this._cleanupBeforeReconnect(connectId, 'manager.mtuFallback', generation, signal);
          const fallbackStartedAt = Date.now();
          device = await raceSignal(this._manager.connectToDevice(connectId), signal);
          this._log('info', 'ble.connect.manager.mtuFallback.done', {
            connectId,
            elapsedMs: Date.now() - fallbackStartedAt,
            device: deviceToLog(device),
          });
        } else {
          throw error;
        }
      }
    }

    const isConnected = await device.isConnected?.().catch(error => {
      this._log('warn', 'ble.connect.isConnected.error', { connectId, error: errorToLog(error) });
      return false;
    });
    this._log('debug', 'ble.connect.deviceResolved', {
      connectId,
      isConnected: Boolean(isConnected),
      device: deviceToLog(device),
    });
    if (isConnected) {
      this._log('info', 'ble.connect.deviceConnect.skipAlreadyConnected', { connectId });
      return device;
    }

    const startedAt = Date.now();
    try {
      this._log('info', 'ble.connect.deviceConnect.start', {
        connectId,
        requestMTU: connectionOptions.requestMTU,
        timeout: connectionOptions.timeout,
      });
      await raceSignal(device.connect(connectionOptions), signal);
      const connectedAfter = await device.isConnected?.().catch(error => {
        this._log('warn', 'ble.connect.deviceConnect.isConnectedAfter.error', {
          connectId,
          error: errorToLog(error),
        });
        return undefined;
      });
      this._log('info', 'ble.connect.deviceConnect.done', {
        connectId,
        elapsedMs: Date.now() - startedAt,
        isConnectedAfter: connectedAfter,
      });
      return device;
    } catch (error) {
      this._log('error', 'ble.connect.deviceConnect.errorBeforeFallback', {
        connectId,
        elapsedMs: Date.now() - startedAt,
        error: errorToLog(error),
        device: deviceToLog(device),
      });
      if (isMtuChangeFailure(error)) {
        this._log('warn', 'ble.connect.deviceConnect.mtuFallback', {
          connectId,
          error: errorToLog(error),
        });
        await this._cleanupBeforeReconnect(
          connectId,
          'deviceConnect.mtuFallback',
          generation,
          signal
        );
        const fallbackStartedAt = Date.now();
        device = await raceSignal(this._manager.connectToDevice(connectId), signal);
        this._log('info', 'ble.connect.deviceConnect.mtuFallback.done', {
          connectId,
          elapsedMs: Date.now() - fallbackStartedAt,
          device: deviceToLog(device),
        });
        return device;
      }
      if (isOperationCancelled(error)) {
        this._log('warn', 'ble.connect.deviceConnect.cancelledNoMtuFallback.start', {
          connectId,
          error: errorToLog(error),
        });
        await this._cleanupBeforeReconnect(
          connectId,
          'deviceConnect.cancelledNoMtuFallback',
          generation,
          signal
        );
        const fallbackStartedAt = Date.now();
        try {
          device = await raceSignal(this._manager.connectToDevice(connectId), signal);
        } catch (fallbackError) {
          this._log('error', 'ble.connect.deviceConnect.cancelledNoMtuFallback.error', {
            connectId,
            elapsedMs: Date.now() - fallbackStartedAt,
            error: errorToLog(fallbackError),
          });
          throw fallbackError;
        }
        const connectedAfter = await device.isConnected?.().catch(isConnectedError => {
          this._log(
            'warn',
            'ble.connect.deviceConnect.cancelledNoMtuFallback.isConnectedAfter.error',
            {
              connectId,
              error: errorToLog(isConnectedError),
            }
          );
          return undefined;
        });
        this._log('info', 'ble.connect.deviceConnect.cancelledNoMtuFallback.done', {
          connectId,
          elapsedMs: Date.now() - fallbackStartedAt,
          isConnectedAfter: connectedAfter,
        });
        return device;
      }
      throw error;
    }
  }

  private async _cleanupBeforeReconnect(
    connectId: string,
    reason: string,
    generation: number,
    signal?: AbortSignal
  ): Promise<void> {
    this._assertConnectCurrent(connectId, generation, signal);
    this._log('info', 'ble.connect.cleanupBeforeReconnect.start', {
      connectId,
      reason,
      backoffMs: RECONNECT_BACKOFF_MS,
    });
    try {
      await this._manager.cancelDeviceConnection(connectId);
      this._log('info', 'ble.connect.cleanupBeforeReconnect.cancel.done', {
        connectId,
        reason,
      });
    } catch (error) {
      this._log('warn', 'ble.connect.cleanupBeforeReconnect.cancel.error', {
        connectId,
        reason,
        error: errorToLog(error),
      });
    }
    await resolveAfter(RECONNECT_BACKOFF_MS, signal);
    this._assertConnectCurrent(connectId, generation, signal);
    this._log('info', 'ble.connect.cleanupBeforeReconnect.done', {
      connectId,
      reason,
    });
  }

  private async _discoverAndTestCharacteristics(
    connectId: string,
    record: ConnectedDeviceRecord
  ): Promise<void> {
    const { device, subscriptions } = record;
    const discoveredDevice = (await device.discoverAllServicesAndCharacteristics()) ?? device;
    this._log('info', 'ble.connect.servicesDiscovered', { connectId });

    const trezorCharacteristics = await this._getCharacteristics(
      discoveredDevice,
      TREZOR_BLE_UUIDS.service
    );
    this._log('info', 'ble.connect.characteristics.trezor', {
      connectId,
      count: trezorCharacteristics.length,
    });

    const writeCharacteristic = trezorCharacteristics.find(
      characteristic => characteristic.uuid?.toLowerCase() === TREZOR_BLE_UUIDS.write
    );
    const notifyCharacteristic = trezorCharacteristics.find(
      characteristic => characteristic.uuid?.toLowerCase() === TREZOR_BLE_UUIDS.notify
    );
    const pushCharacteristic = trezorCharacteristics.find(
      characteristic => characteristic.uuid?.toLowerCase() === TREZOR_BLE_UUIDS.push
    );

    if (!writeCharacteristic) {
      throw connectFailedError('Trezor BLE write characteristic not found.');
    }
    if (!notifyCharacteristic) {
      throw connectFailedError('Trezor BLE notify characteristic not found.');
    }

    const checkLink = () => {
      if (this._connectedDevices.get(connectId) !== record) {
        throw disconnectError('Trezor BLE connection changed during discovery');
      }
    };
    checkLink();
    await this._pairingProbe(connectId, writeCharacteristic);
    checkLink();
    record.device = discoveredDevice;
    record.writeCharacteristic = writeCharacteristic;
    if (pushCharacteristic) {
      subscriptions.push(
        this._startCharacteristicMonitor(connectId, record, pushCharacteristic, 'push')
      );
    } else {
      this._log('warn', 'ble.connect.characteristics.pushMissing', { connectId });
    }
    subscriptions.push(
      this._startCharacteristicMonitor(connectId, record, notifyCharacteristic, 'notify')
    );
    if (this._manager.onDeviceDisconnected) {
      const watcher = this._manager.onDeviceDisconnected(connectId, () =>
        this._onDisconnected(connectId, record)
      );
      subscriptions.push(watcher);
    }
  }

  private async _getCharacteristics(
    device: BlePlxDevice,
    serviceUUID: string
  ): Promise<BlePlxCharacteristic[]> {
    if (!device.characteristicsForService) {
      return [];
    }
    return device.characteristicsForService(serviceUUID);
  }

  private async _pairingProbe(
    connectId: string,
    writeCharacteristic?: BlePlxCharacteristic
  ): Promise<void> {
    await this._writeChunk(connectId, PAIRING_PROBE, 'pairing', true, writeCharacteristic);
  }

  private async _writeChunk(
    connectId: string,
    data: Uint8Array,
    transactionType: string,
    withResponse: boolean,
    writeCharacteristic = this._connectedDevices.get(connectId)?.writeCharacteristic,
    transactionId = this._transactionId(connectId, transactionType)
  ): Promise<void> {
    const base64 = bytesToBase64(data);
    if (withResponse && writeCharacteristic?.writeWithResponse) {
      await writeCharacteristic.writeWithResponse(base64, transactionId);
      return;
    }
    if (!withResponse && writeCharacteristic?.writeWithoutResponse) {
      await writeCharacteristic.writeWithoutResponse(base64, transactionId);
      return;
    }
    if (!withResponse && this._manager.writeCharacteristicWithoutResponseForDevice) {
      await this._manager.writeCharacteristicWithoutResponseForDevice(
        connectId,
        TREZOR_BLE_UUIDS.service,
        TREZOR_BLE_UUIDS.write,
        base64,
        transactionId
      );
      return;
    }
    await this._manager.writeCharacteristicWithResponseForDevice(
      connectId,
      TREZOR_BLE_UUIDS.service,
      TREZOR_BLE_UUIDS.write,
      base64,
      transactionId
    );
  }

  private _startCharacteristicMonitor(
    connectId: string,
    record: ConnectedDeviceRecord,
    characteristic: BlePlxCharacteristic,
    name: 'notify' | 'push'
  ): BlePlxSubscription {
    const listener = (error: unknown, packet: BlePlxCharacteristic | null) => {
      if (this._connectedDevices.get(connectId) !== record) return;
      if (error) {
        const level =
          isOperationCancelled(error) || isDeviceDisconnected(error) ? 'debug' : 'error';
        this._log(level, `ble.${name}.error`, { connectId, error: errorToLog(error) });
        if (hasDisconnectCode(error) || isDeviceDisconnected(error)) {
          this._onDisconnected(connectId, record);
        } else if (name === 'notify') {
          if (isOperationCancelled(error)) {
            this._rejectReaders(connectId, error);
          } else {
            // ble-plx tears down the monitor on non-cancel errors; retire the dead link cleanly.
            const notifyError = isStandardHwkError(error)
              ? error
              : createHwkError({
                  code: HardwareErrorCode.TransportError,
                  message: `Trezor BLE notify error: ${connectId}`,
                  params: { connectId, nativeError: nativeErrorFields(error) },
                });
            this._onDisconnected(connectId, record, notifyError);
          }
        }
        return;
      }
      if (name === 'notify' && packet?.value) {
        this._pushNotification(connectId, base64ToBytes(packet.value));
      }
    };
    if (name === 'notify' && !characteristic.monitor) {
      return this._manager.monitorCharacteristicForDevice(
        connectId,
        TREZOR_BLE_UUIDS.service,
        TREZOR_BLE_UUIDS.notify,
        listener,
        this._transactionId(connectId, 'notify')
      );
    }
    const subscription = characteristic.monitor?.(listener);
    if (!subscription) {
      throw connectFailedError(`Trezor BLE ${name} characteristic does not support monitor.`);
    }
    return subscription;
  }

  private _pushNotification(connectId: string, data: Uint8Array): void {
    const readers = this._pendingReaders.get(connectId) ?? [];
    const reader = readers.shift();
    if (reader) {
      reader.cleanup();
      reader.resolve(data);
      this._pendingReaders.set(connectId, readers);
      return;
    }

    const queued = this._pendingNotifications.get(connectId) ?? [];
    queued.push(data);
    this._pendingNotifications.set(connectId, queued);
  }

  private _rejectReaders(connectId: string, error: unknown): void {
    const readers = this._pendingReaders.get(connectId) ?? [];
    readers.forEach(reader => {
      reader.cleanup();
      reader.reject(error);
    });
    this._pendingReaders.delete(connectId);
  }

  private _transactionId(connectId: string, type: string): string {
    this._transactionSeq += 1;
    return `trezor-${type}-${connectId}-${this._transactionSeq}`;
  }

  private _log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>): void {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-rn-ble', event, data });
    if (!entry) return;

    try {
      this._logger?.(entry);
    } catch {
      // Debug logging must not affect BLE transport behavior.
    }
  }
}

function advertisesTrezorService(device: BlePlxDevice): boolean {
  return (device.serviceUUIDs ?? []).some(isTrezorBleServiceUuid);
}

function asciiToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    bytes[index] = value.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function errorToLog(error: unknown) {
  if (error instanceof Error) {
    const extra = Object.keys(error).reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = (error as unknown as Record<string, unknown>)[key];
      return acc;
    }, {});
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      ...extra,
    };
  }
  if (error && typeof error === 'object') {
    return { ...(error as Record<string, unknown>) };
  }
  return String(error);
}

function deviceToLog(device: BlePlxDevice | undefined): Record<string, unknown> | undefined {
  if (!device) return undefined;
  return {
    id: device.id,
    name: device.name,
    localName: device.localName,
    rssi: device.rssi,
    mtu: device.mtu,
    serviceUUIDs: device.serviceUUIDs,
    manufacturerDataBytes: device.manufacturerData
      ? base64ToBytes(device.manufacturerData).length
      : 0,
    hasConnect: typeof device.connect === 'function',
    hasIsConnected: typeof device.isConnected === 'function',
    hasCancelConnection: typeof device.cancelConnection === 'function',
    hasDiscoverAllServicesAndCharacteristics:
      typeof device.discoverAllServicesAndCharacteristics === 'function',
    hasCharacteristicsForService: typeof device.characteristicsForService === 'function',
  };
}

function managerCapabilities(manager: BlePlxManager): Record<string, boolean> {
  return {
    devices: typeof manager.devices === 'function',
    connectedDevices: typeof manager.connectedDevices === 'function',
    connectToDevice: typeof manager.connectToDevice === 'function',
    cancelDeviceConnection: typeof manager.cancelDeviceConnection === 'function',
    cancelTransaction: typeof manager.cancelTransaction === 'function',
    setLogLevel: typeof manager.setLogLevel === 'function',
    logLevel: typeof manager.logLevel === 'function',
    onDeviceDisconnected: typeof manager.onDeviceDisconnected === 'function',
    writeCharacteristicWithResponseForDevice:
      typeof manager.writeCharacteristicWithResponseForDevice === 'function',
    writeCharacteristicWithoutResponseForDevice:
      typeof manager.writeCharacteristicWithoutResponseForDevice === 'function',
    monitorCharacteristicForDevice: typeof manager.monitorCharacteristicForDevice === 'function',
  };
}

function isMtuChangeFailure(error: unknown): boolean {
  const { errorCode } = (error ?? {}) as { errorCode?: unknown };
  return errorCode === BLE_PLX_ERROR.deviceMtuChangeFailed || errorCode === 'DeviceMTUChangeFailed';
}

function isOperationCancelled(error: unknown): boolean {
  const maybeError = error as { errorCode?: unknown };
  return (
    maybeError?.errorCode === 'OperationCancelled' ||
    maybeError?.errorCode === BLE_PLX_ERROR.operationCancelled
  );
}

function hasDisconnectCode(error: unknown): boolean {
  const { errorCode } = (error ?? {}) as { errorCode?: unknown };
  return errorCode === 'DeviceDisconnected' || errorCode === BLE_PLX_ERROR.deviceDisconnected;
}

function isDeviceDisconnected(error: unknown): boolean {
  const maybeError = error as { message?: unknown };
  return (
    hasDisconnectCode(error) ||
    String(maybeError?.message ?? '')
      .toLowerCase()
      .includes('disconnected')
  );
}

/** The device never answered: the OS does not know it, or the connect timed out. */
function isDeviceUnreachable(error: unknown): boolean {
  const { errorCode } = (error ?? {}) as { errorCode?: unknown };
  return (
    errorCode === BLE_PLX_ERROR.deviceNotFound || errorCode === BLE_PLX_ERROR.operationTimedOut
  );
}

// ATT 15 (insufficient encryption): iOS reports a failed, refused, cancelled or timed-out
// pairing alike; Android reports GATT_AUTH_FAIL (0x89) in androidErrorCode.
function isPairingFailure(error: unknown): boolean {
  const { attErrorCode, androidErrorCode } = (error ?? {}) as {
    attErrorCode?: unknown;
    androidErrorCode?: unknown;
  };
  return attErrorCode === 15 || androidErrorCode === 0x89;
}

/** Native fields only: no stack in error params. */
function nativeErrorFields(error: unknown): Record<string, unknown> {
  const e = (error ?? {}) as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of [
    'message',
    'errorCode',
    'attErrorCode',
    'iosErrorCode',
    'androidErrorCode',
    'reason',
  ]) {
    if (e[key] !== undefined && e[key] !== null) fields[key] = e[key];
  }
  return fields;
}

function isStandardHwkError(error: unknown): error is Error & { code: number } {
  return isHardwareErrorCode((error as { code?: unknown })?.code);
}

// Stale/invalid OS bond: Android GATT_INSUF_AUTHENTICATION (ATT error 5), iOS
// "Peer removed pairing information" (CBError 14). The device rejected link
// encryption — the user must forget it in system Bluetooth settings and re-pair.
function isBleBondInvalid(error: unknown): boolean {
  const e = error as {
    attErrorCode?: unknown;
    iosErrorCode?: unknown;
    reason?: unknown;
  };
  if (e?.attErrorCode === 5 || e?.iosErrorCode === 14) return true;
  const reason = typeof e?.reason === 'string' ? e.reason : '';
  return (
    reason.includes('GATT_INSUF_AUTHENTICATION') ||
    reason.includes('Peer removed pairing information')
  );
}

function normalizeConnectError(connectId: string, error: unknown): Error {
  if (isStandardHwkError(error)) return error;
  const params = { connectId, nativeError: nativeErrorFields(error) };
  if (isBleBondInvalid(error)) {
    return createHwkError({
      code: HardwareErrorCode.BleBondInvalid,
      message: `Trezor BLE bond is invalid; re-pair required: ${connectId}`,
      params,
    });
  }
  if (isPairingFailure(error)) {
    return createHwkError({
      code: HardwareErrorCode.BlePairingTimeout,
      message: `Trezor BLE pairing did not complete: ${connectId}`,
      params,
    });
  }
  if (isDeviceDisconnected(error)) {
    return createHwkError({
      code: HardwareErrorCode.DeviceDisconnected,
      message: `Trezor BLE device disconnected during connect: ${connectId}`,
      params,
    });
  }
  if (isDeviceUnreachable(error)) {
    return createHwkError({
      code: HardwareErrorCode.DeviceNotFound,
      message: `Trezor BLE device did not answer: ${connectId}`,
      params,
    });
  }
  // One generic code for a cause nobody identified, as on desktop.
  return createHwkError({
    code: HardwareErrorCode.BleConnectFailed,
    message: `Trezor BLE connect failed: ${connectId}`,
    params,
  });
}

function abortError(signal: AbortSignal): Error {
  const { reason } = signal as AbortSignal & { reason?: unknown };
  if (reason instanceof Error || isStandardHwkError(reason)) return reason;
  return createHwkError({
    code: HardwareErrorCode.UserAborted,
    message: typeof reason === 'string' && reason ? reason : 'Trezor BLE operation aborted',
  });
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function raceWrite<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  timeoutMs?: number,
  onStop?: () => void
): Promise<T> {
  const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!signal && !hasTimeout) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: (err: Error) => void;
  const onAbort = () => stop(abortError(signal!));
  const raced = new Promise<never>((_, reject) => {
    stop = err => {
      void promise.catch(() => undefined);
      onStop?.();
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (hasTimeout) {
      const timeoutErr = createHwkError({
        code: HardwareErrorCode.OperationTimeout,
        message: `Trezor BLE write timed out after ${timeoutMs}ms`,
        origin: 'transport',
      });
      timer = setTimeout(() => stop(timeoutErr), timeoutMs);
    }
  });
  return Promise.race([promise, raced]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
}

function resolveAfter(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return raceSignal(
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, ms);
    }),
    signal
  ).finally(() => clearTimeout(timer));
}

export async function createRNBlePlxTrezorTransport(
  options?: RNBlePlxTrezorTransportOptions
): Promise<TrezorBleTransport> {
  return RNBlePlxTrezorTransport.create(options);
}
