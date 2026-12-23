import { Buffer } from 'buffer';
import {
  TREZOR_BLE_PACKET_SIZE,
  TREZOR_SAFE_7_MODEL,
  isTrezorBleDescriptor,
} from '@onekeyfe/hwk-trezor-adapter';
import { HardwareErrorCode, createHwkError, isHardwareErrorCode } from '@onekeyfe/hwk-adapter-core';
import {
  TrezorConnectorBase,
  type TrezorConnectorBaseOptions,
  type TrezorConnectorByteTransport,
  type TrezorDebugLogLevel,
  type TrezorDebugLogger,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-connector';

import {
  TrezorElectronBleTransport,
  type TrezorElectronBleTransportOptions,
} from './TrezorElectronBleTransport';

import type { ConnectorDevice } from '@onekeyfe/hwk-adapter-core';
import type { ThirdPartyBleDeviceInfo } from '@onekeyfe/hwk-desktop-noble-ble';

const isStandardHwkError = (error: unknown): error is { code: number } =>
  isHardwareErrorCode((error as { code?: unknown })?.code);

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw (
    signal.reason ??
    createHwkError({
      code: HardwareErrorCode.UserAborted,
      message: 'User aborted operation',
    })
  );
}

export interface TrezorElectronBleConnectorOptions {
  transport?: TrezorElectronBleTransport;
  transportOptions?: TrezorElectronBleTransportOptions;
  thp?: TrezorConnectorBaseOptions['thp'];
  deviceSessionFactory?: TrezorConnectorBaseOptions['deviceSessionFactory'];
}

const INITIAL_READ_TIMEOUT_MS = 5_000;
const INIT_INTERACTION_TIMEOUT_MS = 120_000;
const INIT_WRITE_TIMEOUT_MS = 5_000;
const POST_INIT_WRITE_TIMEOUT_MS = 10_000;

export class TrezorElectronBleConnector extends TrezorConnectorBase {
  readonly connectSupportsAbortSignal = true;

  protected override readonly closeOnLinkFailure = true;

  private _transport: TrezorElectronBleTransport | undefined;

  private readonly _transportOptions?: TrezorElectronBleTransportOptions;

  private readonly _logger?: TrezorDebugLogger;

  constructor(options?: TrezorElectronBleConnectorOptions) {
    super({
      connectionType: 'ble',
      chunkSize: TREZOR_BLE_PACKET_SIZE,
      thp: options?.thp,
      deviceSessionFactory: options?.deviceSessionFactory,
    });
    this._transport = options?.transport;
    this._transportOptions = options?.transportOptions;
    this._logger = options?.transportOptions?.logger;
  }

  protected async enumerateDevices(): Promise<ConnectorDevice[]> {
    const transport = this._ensureTransport();
    const devices = await transport.scan();
    const filtered = devices.filter(isTrezorBleDescriptor);
    if (filtered.length !== devices.length) {
      this._log('info', 'ble.connector.enumerate.filtered', {
        transport: 'electron-ble',
        descriptorCount: devices.length,
        filteredCount: filtered.length,
        dropped: devices.filter(device => !isTrezorBleDescriptor(device)).map(toBleFilterLogSample),
        kept: filtered.map(toBleFilterLogSample),
      });
    }
    return filtered.map(d => ({
      connectId: d.id,
      deviceId: '',
      name: d.name ?? d.localName ?? 'Trezor Safe 7',
      model: TREZOR_SAFE_7_MODEL,
      connectionType: 'ble' as const,
      // Promote the typed BLE fields the device surface already has slots for.
      rssi: d.rssi ?? null,
      isConnectable: d.isConnectable ?? null,
      capabilities: { persistentDeviceIdentity: false },
      // Stash the FULL scan-time advertisement so the app/debug layer sees
      // everything the OS BLE stack exposed (mirrors the WebUSB connector's
      // `raw.descriptor`). This is where a cross-transport identity, if any,
      // would surface (manufacturerData / serviceData / localName).
      raw: {
        transport: 'electron-ble',
        descriptor: d,
      },
    }));
  }

  protected async createByteTransport(
    device: ConnectorDevice,
    connectSignal?: AbortSignal
  ): Promise<TrezorConnectorByteTransport> {
    const transport = this._ensureTransport();
    try {
      await transport.connect(device.connectId, connectSignal);
    } catch (error) {
      // Rethrowing the caught error (typed `unknown`) as-is is intentional.
      // eslint-disable-next-line @typescript-eslint/no-throw-literal
      if (isStandardHwkError(error)) throw error;
      throwIfAborted(connectSignal);
      const reason = error instanceof Error ? error.message : String(error);
      // Preserve message-only failures from older preloads and custom transports.
      const code = /\bdevice not found\b/i.test(reason)
        ? HardwareErrorCode.DeviceNotFound
        : /\bconnect cancelled\b/i.test(reason)
        ? HardwareErrorCode.BlePairingCancelled
        : HardwareErrorCode.BleConnectFailed;
      throw createHwkError({
        code,
        message: `Trezor BLE connect failed: ${device.connectId} (${reason})`,
        params: { connectId: device.connectId, originalError: { message: reason } },
      });
    }

    let initializing = true;
    let receivedFrame = false;
    let timeoutError: Error | undefined;

    const readDuringInit = async (attemptSignal?: AbortSignal): Promise<Uint8Array> => {
      const controller = new AbortController();
      const forwardAbort = () =>
        controller.abort(connectSignal?.aborted ? connectSignal.reason : attemptSignal?.reason);
      if (connectSignal?.aborted || attemptSignal?.aborted) {
        forwardAbort();
      } else {
        connectSignal?.addEventListener('abort', forwardAbort, { once: true });
        attemptSignal?.addEventListener('abort', forwardAbort, { once: true });
      }
      const timeoutMs = receivedFrame ? INIT_INTERACTION_TIMEOUT_MS : INITIAL_READ_TIMEOUT_MS;
      const deadline = setTimeout(() => {
        const err = createHwkError({
          code: HardwareErrorCode.OperationTimeout,
          message: 'Trezor Electron BLE initialization timed out',
          origin: 'transport',
        });
        timeoutError = err;
        controller.abort(err);
      }, timeoutMs);
      try {
        const data = await transport.read(device.connectId, controller.signal);
        receivedFrame = true;
        timeoutError = undefined;
        return data;
      } finally {
        clearTimeout(deadline);
        connectSignal?.removeEventListener('abort', forwardAbort);
        attemptSignal?.removeEventListener('abort', forwardAbort);
      }
    };

    return {
      initializeSession: async session => {
        try {
          return await session.initialize();
        } catch (error) {
          throwIfAborted(connectSignal);
          throw timeoutError ?? error;
        } finally {
          initializing = false;
        }
      },
      write: async (chunk: Buffer, writeSignal?: AbortSignal) => {
        await transport.write(
          device.connectId,
          Uint8Array.from(chunk),
          initializing ? connectSignal ?? writeSignal : writeSignal,
          initializing ? INIT_WRITE_TIMEOUT_MS : POST_INIT_WRITE_TIMEOUT_MS
        );
      },
      read: async (readSignal?: AbortSignal) => {
        // Bound reads only during initialization; post-init THP READ_RESPONSE
        // waits for human confirmation / passphrase / PIN without a short cap.
        const data = initializing
          ? await readDuringInit(readSignal)
          : await transport.read(device.connectId, readSignal);
        return Buffer.from(data);
      },
      close: transport.createLinkCloser(device.connectId),
      onDisconnect: (handler: () => void) => transport.onDisconnect(device.connectId, handler),
    };
  }

  protected resolveUnlistedDevice(deviceId: string): ConnectorDevice | undefined {
    const connectId = deviceId.trim();
    if (!connectId) return undefined;
    return {
      connectId,
      deviceId: '',
      name: 'Trezor Safe 7',
      model: TREZOR_SAFE_7_MODEL,
      capabilities: { persistentDeviceIdentity: false },
    };
  }

  override async cancel(sessionId: string): Promise<void> {
    const hadSession = this.hasSession(sessionId);
    await super.cancel(sessionId);
    if (hadSession) return;
    // Base cancel only settles UI waiters; a connect stuck in the main process
    // must be abandoned there.
    try {
      await this._transport?.cancelPairing(sessionId);
    } catch {
      // Cancel must never throw.
    }
  }

  reset(): void {
    super.reset();
    this._transport?.reset();
    this._transport = undefined;
  }

  private _ensureTransport(): TrezorElectronBleTransport {
    if (!this._transport) {
      this._transport = new TrezorElectronBleTransport(this._transportOptions);
    }
    return this._transport;
  }

  private _log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>): void {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-electron-ble', event, data });
    if (!entry) return;

    try {
      this._logger?.(entry);
    } catch {
      // Debug logging must not affect BLE connector behavior.
    }
  }
}

export function createTrezorElectronBleConnector(
  options?: TrezorElectronBleConnectorOptions
): TrezorElectronBleConnector {
  return new TrezorElectronBleConnector(options);
}

function readStringArrayField(source: ThirdPartyBleDeviceInfo, key: string): string[] | undefined {
  const value = (source as unknown as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function toBleFilterLogSample(device: ThirdPartyBleDeviceInfo): Record<string, unknown> {
  return {
    id: device.id,
    name: device.name,
    localName: device.localName,
    rssi: device.rssi,
    isConnectable: device.isConnectable,
    keys: Object.keys(device).sort(),
    matchesTrezorService: isTrezorBleDescriptor(device),
    serviceUUIDs: readStringArrayField(device, 'serviceUUIDs'),
    serviceUuids: readStringArrayField(device, 'serviceUuids'),
    advertisedServiceUuids: readStringArrayField(device, 'advertisedServiceUuids'),
    serviceSolicitationUuids: device.serviceSolicitationUuids,
    txPowerLevel: device.txPowerLevel,
    manufacturerDataHex: device.manufacturerDataHex,
    serviceData: device.serviceData,
    address: device.address,
    addressType: device.addressType,
    state: device.state,
  };
}
