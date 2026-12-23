import { Buffer } from 'buffer';
import {
  type ConnectorConnectOptions,
  type ConnectorDevice,
  type ConnectorSession,
  HardwareErrorCode,
  createHwkError,
  isKnownNonTargetHardwareVendor,
} from '@onekeyfe/hwk-adapter-core';
import {
  TrezorConnectorBase,
  type TrezorConnectorBaseOptions,
  type TrezorConnectorByteTransport,
  type TrezorDebugLogLevel,
  type TrezorDebugLogger,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-connector';

import { TREZOR_USB_PACKET_SIZE, TREZOR_WEBUSB_FIRMWARE_PRODUCT } from './constants';
import {
  type TrezorWebUsbDescriptor,
  TrezorWebUsbTransport,
  type TrezorWebUsbTransportOptions,
} from './TrezorWebUsbTransport';

export interface TrezorWebUsbConnectorOptions {
  /** Pre-built transport (optional). If omitted, one is created lazily on first use. */
  transport?: TrezorWebUsbTransport;
  /** Options forwarded to a lazily-created transport. Ignored if `transport` is supplied. */
  transportOptions?: TrezorWebUsbTransportOptions;
  thp?: TrezorConnectorBaseOptions['thp'];
  deviceSessionFactory?: TrezorConnectorBaseOptions['deviceSessionFactory'];
}

const productLabel = (descriptor: TrezorWebUsbDescriptor): string => {
  if (descriptor.isBootloader) return 'Trezor (bootloader)';
  return descriptor.productName ?? 'Trezor';
};

const INITIAL_TRANSFER_TIMEOUT_MS = 5000;
const DEVICE_INTERACTION_TIMEOUT_MS = 120000;
const INITIALIZATION_TIMEOUT_MESSAGE = 'Trezor WebUSB initialization timed out';

class Safe7InitialWriteTimeout extends Error {
  readonly code = HardwareErrorCode.OperationTimeout;

  constructor(private readonly usbDevice: USBDevice, private readonly connectId: string) {
    super(INITIALIZATION_TIMEOUT_MESSAGE);
  }

  get reconnectId(): string | undefined {
    return this.usbDevice.opened ? undefined : this.connectId;
  }
}

export class TrezorWebUsbConnector extends TrezorConnectorBase {
  readonly connectSupportsAbortSignal = true;

  private _transport: TrezorWebUsbTransport | undefined;

  private readonly _transportOptions?: TrezorWebUsbTransportOptions;

  private readonly _logger?: TrezorDebugLogger;

  constructor(options?: TrezorWebUsbConnectorOptions) {
    super({
      connectionType: 'usb',
      chunkSize: TREZOR_USB_PACKET_SIZE,
      thp: options?.thp,
      deviceSessionFactory: options?.deviceSessionFactory,
    });
    this._transport = options?.transport;
    this._transportOptions = options?.transportOptions;
    this._logger = options?.transportOptions?.logger;
  }

  /**
   * Trigger the browser's WebUSB permission picker. Must be called from a
   * user-gesture event handler. Returns the chosen device's descriptor; the
   * connector remembers it so subsequent searchDevices() picks it up.
   */
  async requestDevice(): Promise<ConnectorDevice> {
    const transport = this._ensureTransport();
    const descriptor = await transport.requestDevice();
    rejectKnownNonTrezorDevice(descriptor);
    return descriptorToConnectorDevice(descriptor);
  }

  protected async enumerateDevices(): Promise<ConnectorDevice[]> {
    const transport = this._ensureTransport();
    const descriptors = await transport.scan();
    const filtered = descriptors.filter(
      descriptor => !isKnownNonTargetHardwareVendor(descriptor, 'trezor')
    );
    if (filtered.length !== descriptors.length) {
      this._log('info', 'webusb.connector.enumerate.filtered', {
        transport: 'webusb',
        descriptorCount: descriptors.length,
        filteredCount: filtered.length,
        dropped: descriptors
          .filter(descriptor => isKnownNonTargetHardwareVendor(descriptor, 'trezor'))
          .map(toWebUsbFilterLogSample),
        kept: filtered.map(toWebUsbFilterLogSample),
      });
    }
    return filtered.map(descriptorToConnectorDevice);
  }

  async connect(deviceId?: string, options?: ConnectorConnectOptions): Promise<ConnectorSession> {
    options?.signal?.throwIfAborted();
    let abortable = false;
    let notifyAbortable = options?.onAbortableConnect;
    const connectOptions = options && {
      ...options,
      onAbortableConnect: () => {
        abortable = true;
        notifyAbortable?.(() => abortable);
        notifyAbortable = undefined;
      },
    };
    let reconnectId: string;
    try {
      return await super.connect(deviceId, connectOptions);
    } catch (error) {
      if (!(error instanceof Safe7InitialWriteTimeout)) throw error;
      const target = error.reconnectId;
      if (!target) {
        throw createHwkError({ code: error.code, message: error.message });
      }
      reconnectId = target;
    }

    abortable = false;
    try {
      return await super.connect(reconnectId, connectOptions);
    } catch (error) {
      if (!(error instanceof Safe7InitialWriteTimeout)) throw error;
      throw createHwkError({
        code: error.code,
        message: error.message,
        params: { reason: 'trezor-safe7-webusb-write-timeout-after-reconnect' },
      });
    }
  }

  protected async createByteTransport(
    { connectId }: ConnectorDevice,
    connectSignal?: AbortSignal
  ): Promise<TrezorConnectorByteTransport> {
    const transport = this._ensureTransport();
    const usbDevice = await transport.connect(connectId);
    // The descriptor selects the first probe. A THP handshake still has to succeed.
    const preferThp =
      !!this.thp &&
      usbDevice.productId === TREZOR_WEBUSB_FIRMWARE_PRODUCT &&
      usbDevice.productName?.trim().toLowerCase() === 'trezor safe 7';
    let initializing = true;
    let receivedFrame = false;
    let transferAborted = false;
    let timeoutError: Error | undefined;

    const transfer = async <T>(
      run: (signal?: AbortSignal) => Promise<T>,
      attemptSignal: AbortSignal | undefined,
      direction: 'read' | 'write'
    ): Promise<T> => {
      if (!initializing) {
        if (attemptSignal?.aborted) transferAborted = true;
        const markAborted = () => {
          transferAborted = true;
        };
        attemptSignal?.addEventListener('abort', markAborted, { once: true });
        try {
          return await run(attemptSignal);
        } finally {
          attemptSignal?.removeEventListener('abort', markAborted);
        }
      }

      const controller = new AbortController();
      const abort = () =>
        controller.abort(connectSignal?.aborted ? connectSignal.reason : attemptSignal?.reason);
      if (connectSignal?.aborted || attemptSignal?.aborted) abort();
      else {
        connectSignal?.addEventListener('abort', abort, { once: true });
        attemptSignal?.addEventListener('abort', abort, { once: true });
      }

      const timeoutMs =
        direction === 'read' && receivedFrame
          ? DEVICE_INTERACTION_TIMEOUT_MS
          : INITIAL_TRANSFER_TIMEOUT_MS;
      const deadline = setTimeout(() => {
        const unansweredSafe7 = preferThp && !receivedFrame;
        if (unansweredSafe7 && direction === 'write' && usbDevice.serialNumber === connectId) {
          timeoutError = new Safe7InitialWriteTimeout(usbDevice, connectId);
        } else {
          timeoutError = createHwkError({
            code: HardwareErrorCode.OperationTimeout,
            message: INITIALIZATION_TIMEOUT_MESSAGE,
            params:
              unansweredSafe7 && direction === 'read'
                ? { reason: 'trezor-safe7-webusb-no-response' }
                : undefined,
          });
        }
        controller.abort(timeoutError);
      }, timeoutMs);
      try {
        return await run(controller.signal);
      } finally {
        clearTimeout(deadline);
        connectSignal?.removeEventListener('abort', abort);
        attemptSignal?.removeEventListener('abort', abort);
      }
    };

    return {
      initializeSession: async session => {
        try {
          return await session.initialize({ preferThp });
        } catch (error) {
          connectSignal?.throwIfAborted();
          throw timeoutError ?? error;
        } finally {
          initializing = false;
        }
      },
      write: (chunk: Buffer, signal?: AbortSignal) =>
        transfer(
          transferSignal => transport.write(connectId, Uint8Array.from(chunk), transferSignal),
          signal,
          'write'
        ),
      read: async (signal?: AbortSignal) => {
        const data = await transfer(
          transferSignal => transport.read(connectId, transferSignal),
          signal,
          'read'
        );
        receivedFrame = true;
        return Buffer.from(data);
      },
      reconnect: async () => {
        await transport.disconnect(connectId);
        await transport.connect(connectId);
      },
      close: () =>
        transport.disconnect(connectId, {
          abortTransfers: timeoutError !== undefined || connectSignal?.aborted || transferAborted,
        }),
      onDisconnect: handler => transport.onDisconnect(connectId, handler),
    };
  }

  reset(): void {
    super.reset();
    this._transport?.reset();
    this._transport = undefined;
  }

  private _ensureTransport(): TrezorWebUsbTransport {
    if (!this._transport) {
      this._transport = new TrezorWebUsbTransport(this._transportOptions);
    }
    return this._transport;
  }

  private _log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>): void {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-webusb', event, data });
    if (!entry) return;

    try {
      this._logger?.(entry);
    } catch {
      // Debug logging must not affect WebUSB connector behavior.
    }
  }
}

function toWebUsbFilterLogSample(descriptor: TrezorWebUsbDescriptor): Record<string, unknown> {
  return {
    connectId: descriptor.connectId,
    serialNumber: descriptor.serialNumber,
    vendorId: descriptor.vendorId,
    productId: descriptor.productId,
    productName: descriptor.productName,
    manufacturerName: descriptor.manufacturerName,
    isBootloader: descriptor.isBootloader,
    usbVersionMajor: descriptor.usbVersionMajor,
    usbVersionMinor: descriptor.usbVersionMinor,
    usbVersionSubminor: descriptor.usbVersionSubminor,
    deviceClass: descriptor.deviceClass,
    deviceSubclass: descriptor.deviceSubclass,
    deviceProtocol: descriptor.deviceProtocol,
    deviceVersionMajor: descriptor.deviceVersionMajor,
    deviceVersionMinor: descriptor.deviceVersionMinor,
    deviceVersionSubminor: descriptor.deviceVersionSubminor,
    opened: descriptor.opened,
    raw: descriptor.raw,
    matchesTrezorUsbFilter: !isKnownNonTargetHardwareVendor(descriptor, 'trezor'),
  };
}

function rejectKnownNonTrezorDevice(descriptor: TrezorWebUsbDescriptor): void {
  if (!isKnownNonTargetHardwareVendor(descriptor, 'trezor')) return;
  throw createHwkError({
    code: HardwareErrorCode.DeviceMismatch,
    message: 'Selected device is not a supported Trezor device.',
    params: {
      vendorId: descriptor.vendorId,
      productId: descriptor.productId,
      productName: descriptor.productName,
      manufacturerName: descriptor.manufacturerName,
    },
  });
}

function descriptorToConnectorDevice(descriptor: TrezorWebUsbDescriptor): ConnectorDevice {
  // The full WebUSB descriptor goes into `raw` so the app layer (search-
  // devices UI / DB / debug logs) can see everything the host kernel
  // exposed. Promote any field we consume by name onto the typed surface.
  return {
    connectId: descriptor.connectId,
    deviceId: descriptor.serialNumber ?? descriptor.connectId,
    name: productLabel(descriptor),
    model: 'unknown',
    serialNumber: descriptor.serialNumber,
    capabilities: { persistentDeviceIdentity: !!descriptor.serialNumber },
    raw: {
      transport: 'webusb',
      usbAttachmentId: descriptor.usbAttachmentId,
      descriptor,
    },
  };
}

export function createTrezorWebUsbConnector(
  options?: TrezorWebUsbConnectorOptions
): TrezorWebUsbConnector {
  return new TrezorWebUsbConnector(options);
}
