import { DeviceNotRecognizedError } from '@ledgerhq/device-management-kit';

import { LedgerWebHidConnector } from '../LedgerWebHidConnector';

import type { DeviceDescriptor } from '@onekeyfe/hwk-adapter-core';

const mockWebHidTransportFactory = jest.fn();
jest.mock(
  '@ledgerhq/device-transport-kit-web-hid',
  () => ({
    webHidTransportFactory: (...args: unknown[]) => mockWebHidTransportFactory(...args),
  }),
  { virtual: true }
);

describe('LedgerWebHidConnector', () => {
  beforeEach(() => {
    mockWebHidTransportFactory.mockReset();
  });

  it('constructs without throwing', () => {
    expect(() => new LedgerWebHidConnector()).not.toThrow();
  });

  it('declares usb connectionType', () => {
    expect(new LedgerWebHidConnector().connectionType).toBe('usb');
  });

  it('patches WebHID transport metadata and discovery inside the transport factory', async () => {
    const next = jest.fn();
    const originalMap = jest.fn((device: { productId: number; productName: string }) => {
      if (device.productId === 0x4242) {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw new DeviceNotRecognizedError('unknown PID');
      }
      return { id: 'hid-nano-x', name: device.productName };
    });
    const originalUpdate = jest.fn();
    const fakeTransport = {
      getDevices: jest.fn(async () => ({
        caseOf: ({ Right }: { Right: (devices: unknown[]) => void }) =>
          Right([
            { vendorId: 0x2c97, productId: 0x4242, productName: 'Unknown HID' },
            { vendorId: 0x2c97, productId: 0x4011, productName: 'Nano X' },
          ]),
      })),
      mapHIDDeviceToTransportDiscoveredDevice: originalMap,
      updateTransportDiscoveredDevices: originalUpdate,
      _connectionListenersAbortController: new AbortController(),
      _transportDiscoveredDevices: { next },
      _logger: { error: jest.fn() },
    };
    mockWebHidTransportFactory.mockReturnValue(fakeTransport);

    const connector = new LedgerWebHidConnector();
    const factory = await (
      connector as unknown as { _createTransport: () => Promise<(args: unknown) => unknown> }
    )._createTransport();
    const patchedTransport = factory({ tag: 'test-args' }) as typeof fakeTransport;

    expect(mockWebHidTransportFactory).toHaveBeenCalledWith({ tag: 'test-args' });
    expect(patchedTransport).toBe(fakeTransport);
    expect(patchedTransport.updateTransportDiscoveredDevices).not.toBe(originalUpdate);
    expect(patchedTransport.mapHIDDeviceToTransportDiscoveredDevice).not.toBe(originalMap);

    await patchedTransport.updateTransportDiscoveredDevices();

    expect(originalUpdate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith([{ id: 'hid-nano-x', name: 'Nano X' }]);
  });

  describe('_resolveConnectId', () => {
    function resolve(connector: LedgerWebHidConnector, descriptor: DeviceDescriptor): string {
      return (
        connector as unknown as { _resolveConnectId(d: DeviceDescriptor): string }
      )._resolveConnectId(descriptor);
    }

    it('uses descriptor.path directly for non-BLE (USB/HID) transports', () => {
      const c = new LedgerWebHidConnector();
      expect(resolve(c, { path: 'hid-uuid-123', name: 'Nano X a58f', transport: 'USB' })).toBe(
        'hid-uuid-123'
      );
    });

    it('uses descriptor.path for BLE-via-WebHID descriptors too', () => {
      const c = new LedgerWebHidConnector();
      expect(resolve(c, { path: 'ble-path', name: 'Nano X a58f', transport: 'BLE' })).toBe(
        'ble-path'
      );
    });

    it('keeps RN_BLE descriptor.path as connectId', () => {
      const c = new LedgerWebHidConnector();
      expect(
        resolve(c, {
          path: 'CC26DD6E-3493-1698-A22D-81FFA13FEA67',
          name: 'Nano X a58f',
          transport: 'RN_BLE',
        })
      ).toBe('CC26DD6E-3493-1698-A22D-81FFA13FEA67');
    });

    it('does not require a BLE name to resolve connectId', () => {
      const c = new LedgerWebHidConnector();
      expect(
        resolve(c, {
          path: 'CC26DD6E-3493-1698-A22D-81FFA13FEA67',
          name: 'Andox',
          transport: 'BLE',
        })
      ).toBe('CC26DD6E-3493-1698-A22D-81FFA13FEA67');
    });
  });
});
