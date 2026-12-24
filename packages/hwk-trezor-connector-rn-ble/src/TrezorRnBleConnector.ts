import { Buffer } from 'buffer';
import {
  HardwareErrorCode,
  abortWithReason,
  createHwkError,
  isHardwareErrorCode,
} from '@onekeyfe/hwk-adapter-core';
import {
  TrezorConnectorBase,
  type TrezorConnectorBaseOptions,
  type TrezorConnectorByteTransport,
  type TrezorDebugLogLevel,
  type TrezorDebugLogger,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-connector';
import {
  isTrezorSafe7BleDescriptor,
  resolveTrezorBleConnectId,
} from '@onekeyfe/hwk-trezor-adapter';

import { RNBlePlxTrezorTransport, createRNBlePlxTrezorTransport } from './RNBlePlxTrezorTransport';

import type { ConnectorDevice } from '@onekeyfe/hwk-adapter-core';
import type { TrezorBleDescriptor, TrezorBleTransportFactory } from '@onekeyfe/hwk-trezor-adapter';
import type { RNBlePlxTrezorTransportOptions } from './RNBlePlxTrezorTransport';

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

export interface TrezorRnBleConnectorOptions {
  transportFactory?: TrezorBleTransportFactory;
  transportOptions?: RNBlePlxTrezorTransportOptions;
  thp?: TrezorConnectorBaseOptions['thp'];
  deviceSessionFactory?: TrezorConnectorBaseOptions['deviceSessionFactory'];
}

const INITIAL_READ_TIMEOUT_MS = 10_000;
const INIT_INTERACTION_READ_TIMEOUT_MS = 120_000;
const INIT_WRITE_TIMEOUT_MS = 5_000;
const POST_INIT_WRITE_TIMEOUT_MS = 10_000;

export class TrezorRnBleConnector extends TrezorConnectorBase {
  readonly connectSupportsAbortSignal = true;

  protected override readonly closeOnLinkFailure = true;

  private readonly _transportFactory: TrezorBleTransportFactory;

  private readonly _logger?: TrezorDebugLogger;

  private _transport: Awaited<ReturnType<TrezorBleTransportFactory>> | undefined;

  private _transportPromise: Promise<Awaited<ReturnType<TrezorBleTransportFactory>>> | undefined;

  constructor(options?: TrezorRnBleConnectorOptions) {
    super({
      connectionType: 'ble',
      chunkSize: 244,
      thp: options?.thp,
      deviceSessionFactory: options?.deviceSessionFactory,
    });
    this._transportFactory =
      options?.transportFactory ?? (() => createRNBlePlxTrezorTransport(options?.transportOptions));
    this._logger = options?.transportOptions?.logger;
  }

  protected async enumerateDevices(): Promise<ConnectorDevice[]> {
    const transport = await this._ensureTransport();
    const descriptors = await transport.scan();
    const filtered = descriptors.filter(isTrezorSafe7BleDescriptor);
    if (filtered.length !== descriptors.length) {
      this._log('info', 'ble.connector.enumerate.filtered', {
        transport: 'rn-ble',
        descriptorCount: descriptors.length,
        filteredCount: filtered.length,
        dropped: descriptors
          .filter(descriptor => !isTrezorSafe7BleDescriptor(descriptor))
          .map(toRnBleFilterLogSample),
        kept: filtered.map(toRnBleFilterLogSample),
      });
    }

    return filtered.map(descriptor => {
      const connectId = resolveTrezorBleConnectId(descriptor);
      // Stash the full BLE descriptor (rssi, manufacturerData, advertised
      // services, etc.) into `raw` so the UI / debug logs see everything
      // react-native-ble-plx returned.
      return {
        connectId,
        deviceId: '',
        name: descriptor.name ?? 'Trezor Safe 7',
        model: descriptor.model ?? 'T3W1',
        rssi: (descriptor as { rssi?: number | null }).rssi ?? null,
        isConnectable: (descriptor as { isConnectable?: boolean | null }).isConnectable ?? null,
        capabilities: { persistentDeviceIdentity: false },
        raw: {
          transport: 'rn-ble',
          descriptor,
        },
      };
    });
  }

  protected async createByteTransport(
    device: ConnectorDevice,
    connectSignal?: AbortSignal
  ): Promise<TrezorConnectorByteTransport> {
    throwIfAborted(connectSignal);
    const transport = await this._ensureTransport();
    throwIfAborted(connectSignal);
    try {
      await (connectSignal
        ? transport.connect(device.connectId, connectSignal)
        : transport.connect(device.connectId));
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
        params: {
          connectId: device.connectId,
          originalError: { message: reason },
        },
      });
    }

    let initializing = true;
    let receivedFrame = false;

    const readDuringInit = async (attemptSignal?: AbortSignal): Promise<Uint8Array> => {
      const timeoutMs = receivedFrame ? INIT_INTERACTION_READ_TIMEOUT_MS : INITIAL_READ_TIMEOUT_MS;
      const controller = connectSignal && attemptSignal ? new AbortController() : undefined;
      const forward = () => {
        if (controller) {
          abortWithReason(
            controller,
            connectSignal?.aborted ? connectSignal.reason : attemptSignal?.reason
          );
        }
      };
      if (controller) {
        if (connectSignal!.aborted || attemptSignal!.aborted) forward();
        else {
          connectSignal!.addEventListener('abort', forward, { once: true });
          attemptSignal!.addEventListener('abort', forward, { once: true });
        }
      }
      const effectiveSignal = controller?.signal ?? connectSignal ?? attemptSignal;
      try {
        const data = effectiveSignal
          ? await transport.read!(device.connectId, timeoutMs, effectiveSignal)
          : await transport.read!(device.connectId, timeoutMs);
        receivedFrame = true;
        return data;
      } finally {
        if (controller) {
          connectSignal!.removeEventListener('abort', forward);
          attemptSignal!.removeEventListener('abort', forward);
        }
      }
    };

    return {
      initializeSession: async session => {
        try {
          return await session.initialize();
        } catch (error) {
          throwIfAborted(connectSignal);
          throw error;
        } finally {
          initializing = false;
        }
      },
      write: async (chunk: Buffer, writeSignal?: AbortSignal) => {
        if (!transport.write) {
          throw new Error('Trezor RN BLE transport.write is required');
        }
        await transport.write(
          device.connectId,
          Uint8Array.from(chunk),
          initializing ? connectSignal ?? writeSignal : writeSignal,
          initializing ? INIT_WRITE_TIMEOUT_MS : POST_INIT_WRITE_TIMEOUT_MS
        );
      },
      read: async (readSignal?: AbortSignal) => {
        if (!transport.read) {
          throw new Error('Trezor RN BLE transport.read is required');
        }
        // Bound reads only during initialization (10s before first frame, 120s interactive);
        // keep post-init THP READ_RESPONSE unbounded for user PIN/passphrase entry (#15026).
        const data = initializing
          ? await readDuringInit(readSignal)
          : readSignal
          ? await transport.read(device.connectId, 0, readSignal)
          : await transport.read(device.connectId, 0);
        return Buffer.from(data);
      },
      close:
        transport instanceof RNBlePlxTrezorTransport
          ? transport.createLinkCloser(device.connectId)
          : async () => transport.disconnect(device.connectId),
      onDisconnect: transport.onDisconnect
        ? (handler: () => void) => transport.onDisconnect!(device.connectId, handler)
        : undefined,
    };
  }

  override reset(): void {
    super.reset();
    this._transport?.reset?.();
    this._transport = undefined;
    this._transportPromise = undefined;
  }

  protected resolveUnlistedDevice(deviceId: string): ConnectorDevice | undefined {
    const connectId = deviceId.trim();
    if (!connectId) return undefined;

    return {
      connectId,
      deviceId: '',
      name: 'Trezor Safe 7',
      model: 'T3W1',
      capabilities: { persistentDeviceIdentity: false },
    };
  }

  private async _ensureTransport(): Promise<Awaited<ReturnType<TrezorBleTransportFactory>>> {
    if (this._transport) return this._transport;
    if (!this._transportPromise) {
      const pending = Promise.resolve(this._transportFactory()).then(
        transport => {
          if (this._transportPromise !== pending) {
            transport.reset?.();
            throw createHwkError({
              code: HardwareErrorCode.DeviceDisconnected,
              message: 'Trezor RN BLE connector was reset during transport initialization',
            });
          }
          this._transport = transport;
          return transport;
        },
        error => {
          if (this._transportPromise === pending) this._transportPromise = undefined;
          throw error;
        }
      );
      this._transportPromise = pending;
    }
    return this._transportPromise;
  }

  private _log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>): void {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-rn-ble', event, data });
    if (!entry) return;

    try {
      this._logger?.(entry);
    } catch {
      // Debug logging must not affect BLE connector behavior.
    }
  }
}

function readStringArrayField(source: TrezorBleDescriptor, key: string): string[] | undefined {
  const value = (source as unknown as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function toRnBleFilterLogSample(descriptor: TrezorBleDescriptor): Record<string, unknown> {
  return {
    id: descriptor.id,
    path: descriptor.path,
    deviceId: descriptor.deviceId,
    name: descriptor.name,
    model: descriptor.model,
    keys: Object.keys(descriptor).sort(),
    matchesTrezorService: isTrezorSafe7BleDescriptor(descriptor),
    serviceUUIDs: readStringArrayField(descriptor, 'serviceUUIDs'),
    serviceUuids: readStringArrayField(descriptor, 'serviceUuids'),
    advertisedServiceUuids: readStringArrayField(descriptor, 'advertisedServiceUuids'),
  };
}
