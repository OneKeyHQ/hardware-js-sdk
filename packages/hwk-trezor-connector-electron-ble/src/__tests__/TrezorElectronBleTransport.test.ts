import { Buffer } from 'buffer';
import { HardwareErrorCode } from '@onekeyfe/hwk-adapter-core';
import { TREZOR_BLE_UUIDS } from '@onekeyfe/hwk-trezor-adapter';

import { TrezorElectronBleConnector } from '../TrezorElectronBleConnector';
import { TREZOR_BLE_CONNECT_PROFILE } from '../bleProfile';
import { TrezorElectronBleTransport } from '../TrezorElectronBleTransport';

import type { ThirdPartyBleApi, ThirdPartyBleDeviceInfo } from '@onekeyfe/hwk-desktop-noble-ble';

type NotificationHandler = (id: string, hex: string) => void;
type DisconnectHandler = (id: string) => void;

/** Fake `window.desktopApi.trezorBle` for unit tests. */
class FakeBridge implements ThirdPartyBleApi {
  scan = jest.fn(
    async (): Promise<ThirdPartyBleDeviceInfo[]> => [
      {
        id: 'BLE-1',
        name: 'Trezor Safe 7',
        rssi: -50,
        advertisedServiceUuids: [TREZOR_BLE_UUIDS.service],
      },
    ]
  );

  getDevice = jest.fn(async () => null);

  readRssi = jest.fn(async () => -50);

  stopScan = jest.fn(async (_vendor?: string) => undefined);

  cancelPairing = jest.fn(async (_options?: { vendor: string; id?: string }) => undefined);

  connect = jest.fn(async (id: string) => ({ id, name: 'Trezor Safe 7' }));

  disconnect = jest.fn(async (_id: string) => undefined);

  subscribe = jest.fn(async (_id: string): Promise<void> => undefined);

  unsubscribe = jest.fn(async (_id: string) => undefined);

  write = jest.fn(async (_id: string, _hex: string) => undefined);

  checkAvailability = jest.fn(async () => ({
    available: true,
    state: 'poweredOn',
    initialized: true,
  }));

  private readonly notif = new Set<NotificationHandler>();

  private readonly disc = new Set<DisconnectHandler>();

  onNotification = (handler: NotificationHandler): (() => void) => {
    this.notif.add(handler);
    return () => this.notif.delete(handler);
  };

  onDeviceDisconnected = (handler: DisconnectHandler): (() => void) => {
    this.disc.add(handler);
    return () => this.disc.delete(handler);
  };

  emitNotification(id: string, hex: string): void {
    for (const h of this.notif) h(id, hex);
  }

  emitDisconnect(id: string): void {
    for (const h of this.disc) h(id);
  }
}

describe('TrezorElectronBleTransport', () => {
  test('constructor reports missing Electron BLE bridge as standard BridgeNotFound', () => {
    try {
      new TrezorElectronBleTransport();
      throw new Error('expected constructor to throw');
    } catch (error) {
      expect(error).toMatchObject({
        code: HardwareErrorCode.BridgeNotFound,
        message:
          'TrezorElectronBleTransport: no bridge found — pass `bridge` or expose `window.desktopApi.trezorBle` from your Electron preload script',
      });
    }
  });

  test('connect subscribes and disconnect unsubscribes', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });

    await transport.connect('BLE-1');
    // The shared handler holds no vendor defaults, so the profile travels with every connect.
    expect(bridge.connect).toHaveBeenCalledWith('BLE-1', TREZOR_BLE_CONNECT_PROFILE);
    expect(bridge.subscribe).toHaveBeenCalledWith('BLE-1');

    await transport.disconnect('BLE-1');
    expect(bridge.unsubscribe).toHaveBeenCalledWith('BLE-1');
    expect(bridge.disconnect).toHaveBeenCalledWith('BLE-1');
  });

  test('a replacement link survives the previous unsubscribe completing late', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');
    bridge.unsubscribe.mockImplementationOnce(async () => {
      await transport.connect('BLE-1');
      return undefined;
    });
    await transport.disconnect('BLE-1');
    expect(bridge.disconnect).not.toHaveBeenCalled();
  });

  test('write forwards as hex', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    await transport.write('BLE-1', new Uint8Array([0x3f, 0x23, 0xaa]));
    expect(bridge.write).toHaveBeenCalledWith('BLE-1', '3f23aa');
  });

  test('read resolves with the next notification when one is already queued', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    bridge.emitNotification('BLE-1', 'deadbeef');
    const out = await transport.read('BLE-1');
    expect(Buffer.from(out).toString('hex')).toBe('deadbeef');
  });

  test('read awaits notification when queue empty', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    const pending = transport.read('BLE-1');
    bridge.emitNotification('BLE-1', 'cafe');
    const out = await pending;
    expect(Buffer.from(out).toString('hex')).toBe('cafe');
  });

  test('onDisconnect fires when bridge reports unexpected disconnect', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    const fired = jest.fn();
    transport.onDisconnect('BLE-1', fired);
    bridge.emitDisconnect('BLE-1');
    expect(fired).toHaveBeenCalledTimes(1);
  });

  test('disconnect failure path rejects pending reads with DeviceDisconnected', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    const pending = transport.read('BLE-1');
    bridge.emitDisconnect('BLE-1');
    await expect(pending).rejects.toMatchObject({ code: HardwareErrorCode.DeviceDisconnected });
  });

  test('reset tears down listeners and clears state', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    transport.reset();

    // After reset, reading without a connect should reject with not-connected
    await expect(transport.read('BLE-1')).rejects.toThrow(/not connected/);
  });
});

describe('TrezorElectronBleConnector', () => {
  test('a failed THP initialization releases the link and queued data before a manual retry', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    const failure = new Error('RetriesExceeded');
    const initialize = jest
      .fn()
      .mockImplementationOnce(async () => {
        bridge.emitNotification('BLE-1', '01');
        throw failure;
      })
      .mockResolvedValue({ model: 'T3W1' });
    const connector = new TrezorElectronBleConnector({
      transport,
      deviceSessionFactory: jest.fn().mockReturnValue({ initialize }),
    });
    bridge.disconnect.mockRejectedValueOnce(new Error('already disconnected'));
    await expect(connector.connect('BLE-1')).rejects.toBe(failure);
    expect(bridge.disconnect).toHaveBeenCalledWith('BLE-1');
    expect(bridge.connect).toHaveBeenCalledTimes(1);

    await connector.connect('BLE-1');
    expect(bridge.connect).toHaveBeenCalledTimes(2);
    expect(bridge.subscribe).toHaveBeenCalledTimes(2);
    await transport.write('BLE-1', Uint8Array.of(2));
    bridge.emitNotification('BLE-1', '03');
    await expect(transport.read('BLE-1')).resolves.toEqual(Uint8Array.of(3));
  });

  test.each(['cancel', 'disconnect', 'close', 'reset'])(
    'a late initialization failure after %s spares the replacement link',
    async reason => {
      const bridge = new FakeBridge();
      const transport = new TrezorElectronBleTransport({ bridge });
      const initialize = async () => {
        if (reason === 'cancel') await transport.cancelPairing('BLE-1');
        else if (reason === 'disconnect') bridge.emitDisconnect('BLE-1');
        else if (reason === 'close') await transport.disconnect('BLE-1');
        else transport.reset();
        bridge.disconnect.mockClear();
        await transport.connect('BLE-1');
        throw new Error('old request');
      };
      const connector = new TrezorElectronBleConnector({
        transport,
        deviceSessionFactory: jest.fn().mockReturnValue({ initialize }),
      });
      await expect(connector.connect('BLE-1')).rejects.toThrow('old request');
      expect(bridge.disconnect).not.toHaveBeenCalled();
      await expect(transport.write('BLE-1', Uint8Array.of(1))).resolves.toBeUndefined();
    }
  );

  function connectedFixture() {
    const bridge = new FakeBridge();
    const call = jest.fn();
    const connector = new TrezorElectronBleConnector({
      transportOptions: { bridge },
      deviceSessionFactory: jest.fn().mockReturnValue({
        initialize: async () => ({ model: 'T3W1' }),
        call,
      }),
    });
    return { bridge, call, connector };
  }

  test.each([
    [HardwareErrorCode.DeviceDisconnected, undefined, true],
    [HardwareErrorCode.TransportError, undefined, true],
    [HardwareErrorCode.OperationTimeout, 'transport', true],
    [HardwareErrorCode.OperationTimeout, undefined, false],
    [HardwareErrorCode.UserRejected, 'device', false],
  ] as const)('call error %i from %s closes only a failed link', async (code, origin, close) => {
    const { bridge, call, connector } = connectedFixture();
    const onDisconnect = jest.fn();
    connector.on('device-disconnect', onDisconnect);
    await connector.connect('BLE-1');
    call.mockRejectedValueOnce({ code, origin, message: 'original' });
    bridge.disconnect.mockRejectedValueOnce(new Error('already disconnected'));
    await expect(connector.call('BLE-1', 'getFeatures', { refresh: true })).resolves.toMatchObject({
      success: false,
      error: { code, message: 'original' },
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(bridge.disconnect).toHaveBeenCalledTimes(close ? 1 : 0);
    await connector.connect('BLE-1');
    expect(bridge.connect).toHaveBeenCalledTimes(close ? 2 : 1);
  });

  test('a rejected local Features snapshot leaves the link available', async () => {
    const { bridge, connector } = connectedFixture();
    await connector.connect('BLE-1');
    await expect(connector.call('BLE-1', '__acceptFeatures', 0)).resolves.toMatchObject({
      success: false,
      error: { code: HardwareErrorCode.DeviceDisconnected },
    });
    expect(bridge.disconnect).not.toHaveBeenCalled();
  });

  test('a late call error cannot retire a replacement session', async () => {
    const { bridge, call, connector } = connectedFixture();
    await connector.connect('BLE-1');
    call.mockImplementationOnce(async () => {
      bridge.emitDisconnect('BLE-1');
      await connector.connect('BLE-1');
      throw Object.assign(new Error('old link'), { code: HardwareErrorCode.DeviceDisconnected });
    });
    await connector.call('BLE-1', 'getFeatures', { refresh: true });
    await expect(connector.call('BLE-1', 'getFeatures', {})).resolves.toMatchObject({
      success: true,
    });
    expect(bridge.disconnect).not.toHaveBeenCalled();
  });

  test('enumerateDevices maps bridge.scan results to ConnectorDevice', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    const devices = await connector.searchDevices();
    expect(devices).toEqual([
      {
        connectId: 'BLE-1',
        deviceId: '',
        name: 'Trezor Safe 7',
        model: 'T3W1',
        connectionType: 'ble',
        rssi: -50,
        isConnectable: null,
        capabilities: { persistentDeviceIdentity: false },
        raw: {
          transport: 'electron-ble',
          descriptor: {
            id: 'BLE-1',
            name: 'Trezor Safe 7',
            rssi: -50,
            advertisedServiceUuids: [TREZOR_BLE_UUIDS.service],
          },
        },
      },
    ]);
  });

  test('enumerateDevices filters out non-Trezor BLE devices', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([
      {
        id: 'BLE-TREZOR',
        name: 'Unknown',
        rssi: -50,
        advertisedServiceUuids: [TREZOR_BLE_UUIDS.service.replace(/-/g, '')],
      },
      {
        id: 'BLE-ONEKEY',
        name: 'Trezor Safe 7',
        rssi: -45,
        advertisedServiceUuids: ['00000001-0000-1000-8000-00805f9b34fb'],
      },
      { id: 'BLE-LEDGER', name: 'Trezor Safe 7', rssi: -40 },
    ]);
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    const devices = await connector.searchDevices();

    expect(devices.map(d => d.connectId)).toEqual(['BLE-TREZOR']);
  });

  test('logs filtered descriptor fields only when Electron BLE scan drops devices', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([
      {
        id: 'BLE-UNKNOWN',
        name: 'Unknown',
        localName: 'Unknown',
        rssi: -52,
        isConnectable: true,
      },
    ]);
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({
      transport,
      transportOptions: {
        bridge,
        logger: entry => logs.push({ event: entry.event, data: entry.data }),
      },
    });

    const devices = await connector.searchDevices();

    expect(devices).toEqual([]);
    expect(logs).toContainEqual({
      event: 'ble.connector.enumerate.filtered',
      data: {
        transport: 'electron-ble',
        descriptorCount: 1,
        filteredCount: 0,
        dropped: [
          {
            id: 'BLE-UNKNOWN',
            name: 'Unknown',
            localName: 'Unknown',
            rssi: -52,
            isConnectable: true,
            keys: ['id', 'isConnectable', 'localName', 'name', 'rssi'],
            matchesTrezorService: false,
            serviceUUIDs: undefined,
            serviceUuids: undefined,
            advertisedServiceUuids: undefined,
            serviceSolicitationUuids: undefined,
            txPowerLevel: undefined,
            manufacturerDataHex: undefined,
            serviceData: undefined,
            address: undefined,
            addressType: undefined,
            state: undefined,
          },
        ],
        kept: [],
      },
    });
  });

  test('does not log Electron BLE scan details when no devices are filtered', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([]);
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({
      transport,
      transportOptions: {
        bridge,
        logger: entry => logs.push({ event: entry.event, data: entry.data }),
      },
    });

    await expect(connector.searchDevices()).resolves.toEqual([]);

    expect(logs.some(log => log.event === 'ble.connector.enumerate.filtered')).toBe(false);
  });

  test('createByteTransport.read receives bytes from emitted notifications', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');

    bridge.emitNotification('BLE-1', '01020304');
    const data = await transport.read('BLE-1');
    expect(Buffer.from(data).toString('hex')).toBe('01020304');
  });

  // The host codes what it can identify; the connector reads no text.
  test.each([
    [
      {
        message: 'The device removed its Bluetooth pairing with this computer',
        code: HardwareErrorCode.BleBondInvalid,
        params: { phase: 'connect', nativeErrorDomain: 'CBErrorDomain', nativeErrorCode: 14 },
      },
      HardwareErrorCode.BleBondInvalid,
    ],
    [
      {
        message: 'BLE device not found: BLE-STALE',
        code: HardwareErrorCode.DeviceNotFound,
        params: { phase: 'connect', notAdvertising: true },
      },
      HardwareErrorCode.DeviceNotFound,
    ],
    // cancelPairing abandoned the connect: the user stopped it, the device is not unreachable.
    [
      {
        message: 'connect cancelled: BLE-1',
        code: HardwareErrorCode.BlePairingCancelled,
        params: { phase: 'connect' },
      },
      HardwareErrorCode.BlePairingCancelled,
    ],
    // Older preloads only preserve the Error message.
    [{ message: 'connect cancelled: BLE-1' }, HardwareErrorCode.BlePairingCancelled],
    [{ message: 'remote BLE device not found' }, HardwareErrorCode.DeviceNotFound],
    // A host's own code is not ours.
    [{ message: 'host failure', code: -99999 }, HardwareErrorCode.BleConnectFailed],
  ])('a serialized host rejection %p reports %p', async (rejection, code) => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([]);
    bridge.connect.mockRejectedValueOnce(rejection);
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    await expect(connector.connect('BLE-1')).rejects.toMatchObject({ code });
  });

  test('keeps the reason the host gave for Bluetooth being unavailable', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([]);
    bridge.connect.mockRejectedValueOnce({
      message: 'Bluetooth is unavailable (state: poweredOff)',
      code: HardwareErrorCode.DevicePermissionDenied,
      params: { permissionDeniedReason: 'bluetoothTurnedOff', bluetoothState: 'poweredOff' },
    });
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    await expect(connector.connect('BLE-1')).rejects.toMatchObject({
      code: HardwareErrorCode.DevicePermissionDenied,
      params: { permissionDeniedReason: 'bluetoothTurnedOff' },
    });
  });

  // A failure the host could not attribute: a GATT "connection failed" and a
  // connect timeout both collapse to one generic BleConnectFailed.
  test('connect "connection failed" reports BleConnectFailed', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([]);
    bridge.connect.mockRejectedValueOnce(new Error('connection failed'));
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    await expect(connector.connect('BLE-1')).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
    });
  });

  test('connect timeout reports BleConnectFailed', async () => {
    const bridge = new FakeBridge();
    bridge.scan.mockResolvedValueOnce([]);
    bridge.connect.mockRejectedValueOnce(new Error('connect timed out after 31000ms'));
    const transport = new TrezorElectronBleTransport({ bridge });
    const connector = new TrezorElectronBleConnector({ transport });

    await expect(connector.connect('BLE-2')).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
    });
  });
});

describe('targeted pairing cancellation', () => {
  it('only sends the devices owned by this transport and rejects late subscription completion', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    let finish!: () => void;
    bridge.subscribe.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    const pending = transport.connect('BLE-1');
    await new Promise<void>(resolve => {
      setImmediate(resolve);
    });
    await transport.cancelPairing();
    expect(bridge.cancelPairing).toHaveBeenCalledWith({
      vendor: TREZOR_BLE_CONNECT_PROFILE.vendor,
      id: 'BLE-1',
    });
    expect(bridge.stopScan).toHaveBeenCalledWith(TREZOR_BLE_CONNECT_PROFILE.vendor);
    finish();
    await expect(pending).rejects.toMatchObject({ code: HardwareErrorCode.BlePairingCancelled });
    expect(bridge.disconnect).toHaveBeenCalledWith('BLE-1');
    transport.reset();
  });

  it('ignores a cancellation acknowledgement for a replaced link', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');
    bridge.cancelPairing.mockImplementationOnce(async () => {
      bridge.emitDisconnect('BLE-1');
      await transport.connect('BLE-1');
      return undefined;
    });
    await transport.cancelPairing('BLE-1');
    await expect(transport.write('BLE-1', Uint8Array.of(1))).resolves.toBeUndefined();
  });

  it('targeted cancel retires only that local link and allows reconnecting it', async () => {
    const bridge = new FakeBridge();
    const transport = new TrezorElectronBleTransport({ bridge });
    await transport.connect('BLE-1');
    await transport.connect('BLE-2');
    const disconnected = jest.fn();
    transport.onDisconnect('BLE-1', disconnected);
    await transport.cancelPairing('BLE-1');
    expect(bridge.cancelPairing).toHaveBeenCalledTimes(1);
    expect(bridge.cancelPairing).toHaveBeenCalledWith({
      vendor: TREZOR_BLE_CONNECT_PROFILE.vendor,
      id: 'BLE-1',
    });
    expect(disconnected).toHaveBeenCalledTimes(1);
    await expect(transport.write('BLE-1', new Uint8Array())).rejects.toThrow('not connected');
    await expect(transport.write('BLE-2', new Uint8Array())).resolves.toBeUndefined();
    await transport.connect('BLE-1');
    expect(bridge.connect).toHaveBeenCalledTimes(3);
    transport.reset();
  });
});
