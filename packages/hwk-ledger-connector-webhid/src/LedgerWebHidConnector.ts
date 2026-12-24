import { DeviceNotRecognizedError } from '@ledgerhq/device-management-kit';
import { LedgerConnectorBase } from '@onekeyfe/hwk-ledger-adapter';

import type { LedgerDeviceManager } from '@onekeyfe/hwk-ledger-adapter';
import type { DeviceDescriptor, IConnector } from '@onekeyfe/hwk-adapter-core';
import type { DeviceManagementKit, TransportFactory } from '@ledgerhq/device-management-kit';

type WebHidRawDevice = {
  vendorId?: number;
  productId?: number;
  productName?: string;
  serialNumber?: string;
};

type WebHidTransportDiscoveredDevice = {
  id?: string;
  name?: string;
};

type WebHidGetDevicesResult<TDevice> = {
  caseOf: (handlers: {
    Left: (error: unknown) => void;
    Right: (devices: TDevice[]) => void;
  }) => void;
};

type WebHidTransportLogger = {
  error: (message: string, options?: { data?: Record<string, unknown> }) => void;
};

type WebHidTransportWithMapper = {
  mapHIDDeviceToTransportDiscoveredDevice?: (
    device: WebHidRawDevice
  ) => WebHidTransportDiscoveredDevice;
};

type WebHidTransportWithDiscovery = WebHidTransportWithMapper & {
  getDevices?: () => PromiseLike<WebHidGetDevicesResult<WebHidRawDevice>>;
  updateTransportDiscoveredDevices?: () => Promise<void>;
  _connectionListenersAbortController?: AbortController;
  _transportDiscoveredDevices?: {
    next: (devices: WebHidTransportDiscoveredDevice[]) => void;
  };
  _logger?: WebHidTransportLogger;
};

type WebHidMetadata = {
  vendor?: number;
  product?: number;
  productName?: string;
  serialNumber?: string;
};

const webHidMetadataByPath = new Map<string, WebHidMetadata>();

function isDeviceNotRecognizedError(error: unknown): boolean {
  return (
    error instanceof DeviceNotRecognizedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { _tag?: unknown })._tag === 'DeviceNotRecognizedError')
  );
}

export function patchLedgerWebHidTransportMetadata<T>(transport: T): T {
  const target = transport as unknown as WebHidTransportWithMapper;
  const original = target?.mapHIDDeviceToTransportDiscoveredDevice;
  if (typeof original !== 'function') {
    return transport;
  }

  target.mapHIDDeviceToTransportDiscoveredDevice = function patchedMapHidDevice(
    this: WebHidTransportWithMapper,
    device: WebHidRawDevice
  ) {
    const mappedDevice = original.call(this, device);
    if (mappedDevice.id) {
      webHidMetadataByPath.set(mappedDevice.id, {
        vendor: device.vendorId,
        product: device.productId,
        productName: device.productName,
        serialNumber: device.serialNumber,
      });
    }
    return mappedDevice;
  };

  return transport;
}

export function patchLedgerWebHidTransportDiscovery<T>(transport: T): T {
  const target = transport as unknown as WebHidTransportWithDiscovery;
  if (
    !target ||
    typeof target.getDevices !== 'function' ||
    typeof target.mapHIDDeviceToTransportDiscoveredDevice !== 'function' ||
    typeof target.updateTransportDiscoveredDevices !== 'function' ||
    typeof target._transportDiscoveredDevices?.next !== 'function'
  ) {
    return transport;
  }

  let discoveryGeneration = 0;
  let publishedGeneration = 0;

  target.updateTransportDiscoveredDevices = async function patchedUpdateTransportDiscoveredDevices(
    this: WebHidTransportWithDiscovery
  ): Promise<void> {
    const generation = ++discoveryGeneration;
    (await this.getDevices!()).caseOf({
      Left: error => {
        this._logger?.error('Error while getting accessible device', {
          data: { error },
        });
      },
      Right: devices => {
        // Only a newer successful snapshot supersedes this read.
        if (
          this._connectionListenersAbortController?.signal?.aborted ||
          generation < publishedGeneration
        ) {
          return;
        }

        // Keep recognized devices available when an authorized HID has an unknown PID.
        const discovered: WebHidTransportDiscoveredDevice[] = [];
        for (const device of devices) {
          try {
            discovered.push(this.mapHIDDeviceToTransportDiscoveredDevice!(device));
          } catch (error) {
            if (!isDeviceNotRecognizedError(error)) {
              throw error;
            }
          }
        }

        publishedGeneration = generation;
        this._transportDiscoveredDevices!.next(discovered);
      },
    });
  };

  return transport;
}

export interface LedgerWebHidConnectorOptions {
  /**
   * Pre-built DMK instance. If not provided, a DMK will be created
   * lazily on first use via `@ledgerhq/device-management-kit` and
   * `@ledgerhq/device-transport-kit-web-hid`.
   */
  dmk?: DeviceManagementKit;
}

/**
 * IConnector implementation for Ledger hardware wallets via WebHID.
 *
 * Extends LedgerConnectorBase with the WebHID transport factory.
 */
export class LedgerWebHidConnector extends LedgerConnectorBase implements IConnector {
  constructor(options?: LedgerWebHidConnectorOptions) {
    super(
      async () => {
        const { webHidTransportFactory } = await import('@ledgerhq/device-transport-kit-web-hid');
        return ((args: Parameters<TransportFactory>[0]) =>
          patchLedgerWebHidTransportDiscovery(
            patchLedgerWebHidTransportMetadata(webHidTransportFactory(args))
          )) as TransportFactory;
      },
      { connectionType: 'usb', dmk: options?.dmk }
    );
  }

  protected override async _discoverDescriptors(
    dm: LedgerDeviceManager
  ): Promise<DeviceDescriptor[]> {
    const descriptors = await super._discoverDescriptors(dm);
    return descriptors.map(d => {
      const metadata = webHidMetadataByPath.get(d.path);
      return {
        ...d,
        vendor: metadata?.vendor ?? d.vendor,
        product: metadata?.product ?? d.product,
        productName: metadata?.productName ?? d.productName,
        serialNumber: metadata?.serialNumber ?? d.serialNumber,
      };
    });
  }
}
