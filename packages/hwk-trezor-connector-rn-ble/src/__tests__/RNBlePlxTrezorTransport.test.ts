import { jest as timerJest } from '@jest/globals';
import { TREZOR_BLE_UUIDS } from '@onekeyfe/hwk-trezor-adapter';
import { HardwareErrorCode } from '@onekeyfe/hwk-adapter-core';

import { RNBlePlxTrezorTransport } from '../RNBlePlxTrezorTransport';
import { TrezorRnBleConnector } from '../TrezorRnBleConnector';

type NotifyListener = (error: unknown, characteristic: { value?: string | null } | null) => void;

describe('RNBlePlxTrezorTransport', () => {
  function createCharacteristic(uuid: string) {
    return {
      uuid,
      deviceID: 'safe-7',
      writeWithResponse: jest.fn().mockResolvedValue({}),
      writeWithoutResponse: jest.fn().mockResolvedValue({}),
      monitor: jest.fn((_listener: NotifyListener) => ({ remove: jest.fn() })),
    };
  }

  function createConnectedDevice(
    id: string,
    characteristics: Partial<ReturnType<typeof createCharacteristic>>[] = [
      createCharacteristic(TREZOR_BLE_UUIDS.write),
      createCharacteristic(TREZOR_BLE_UUIDS.notify),
      createCharacteristic(TREZOR_BLE_UUIDS.push),
    ]
  ) {
    return {
      id,
      name: 'Trezor Safe 7',
      connect: jest.fn(),
      cancelConnection: jest.fn(),
      discoverAllServicesAndCharacteristics: jest.fn().mockResolvedValue(undefined),
      characteristicsForService: jest.fn().mockResolvedValue(characteristics),
      requestMTU: jest.fn().mockResolvedValue({
        id,
        name: 'Trezor Safe 7',
        discoverAllServicesAndCharacteristics: jest.fn().mockResolvedValue(undefined),
        characteristicsForService: jest.fn().mockResolvedValue(characteristics),
      }),
    };
  }

  function createLink() {
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const write = createCharacteristic(TREZOR_BLE_UUIDS.write);
    const notify = createCharacteristic(TREZOR_BLE_UUIDS.notify);
    const push = createCharacteristic(TREZOR_BLE_UUIDS.push);
    const device = createConnectedDevice('safe-7', [write, notify, push]);
    const watch = jest.fn((_id: string, _listener: (error: unknown, device: null) => void) => ({
      remove: jest.fn(),
    }));
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockResolvedValue(device),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      onDeviceDisconnected: watch,
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({
      manager,
      logger: entry => logs.push({ event: entry.event, data: entry.data }),
    });
    const connector = (initialize: () => Promise<unknown>, call?: () => Promise<void>) =>
      new TrezorRnBleConnector({
        transportFactory: async () => transport,
        deviceSessionFactory: jest.fn().mockReturnValue({ initialize, call }),
      });
    const expectReleased = (round = 0) => {
      for (const subscription of [notify.monitor, push.monitor, watch]) {
        expect(subscription.mock.results[round].value.remove).toHaveBeenCalledTimes(1);
      }
    };
    return {
      transport,
      connector,
      manager,
      logs,
      device,
      write,
      notify,
      push,
      watch,
      expectReleased,
    };
  }

  it('releases a failed initialization and ignores late notifications and disconnects', async () => {
    const { transport, connector, device, notify, watch, expectReleased } = createLink();
    const failure = new Error('RetriesExceeded');
    device.cancelConnection.mockRejectedValueOnce(new Error('already disconnected'));
    const ble = connector(async () => {
      notify.monitor.mock.calls[0][0](null, { value: 'AQ==' });
      throw failure;
    });
    await expect(ble.connect(device.id)).rejects.toBe(failure);
    expect(device.cancelConnection).toHaveBeenCalledTimes(1);
    expectReleased();
    await transport.connect(device.id);
    const read = transport.read(device.id);
    notify.monitor.mock.calls[0][0](null, { value: 'Aw==' });
    watch.mock.calls[0][1](null, null);
    notify.monitor.mock.calls[1][0](null, { value: 'Ag==' });
    await expect(read).resolves.toEqual(Uint8Array.of(2));
    watch.mock.calls[1][1](null, null);
    expectReleased(1);
  });

  it('releases a partial subscription when notify setup throws', async () => {
    const { transport, device, notify, push } = createLink();
    notify.monitor.mockImplementationOnce(() => {
      throw new Error('subscribe failed');
    });
    await expect(transport.connect(device.id)).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
    });
    expect(push.monitor.mock.results[0].value.remove).toHaveBeenCalledTimes(1);
    expect(device.cancelConnection).toHaveBeenCalledTimes(1);
    await expect(transport.read(device.id, 10)).rejects.toThrow('not connected');
  });

  it('does not close a replacement link when initialization fails late', async () => {
    const { transport, connector, device, watch, notify } = createLink();
    const ble = connector(async () => {
      watch.mock.calls[0][1](null, null);
      await transport.connect(device.id);
      throw new Error('late failure');
    });
    await expect(ble.connect(device.id)).rejects.toThrow('late failure');
    expect(device.cancelConnection).not.toHaveBeenCalled();
    notify.monitor.mock.calls[1][0](null, { value: 'Ag==' });
    await expect(transport.read(device.id)).resolves.toEqual(Uint8Array.of(2));
    await transport.disconnect(device.id);
  });

  it('uses discovered characteristic objects for proof, write, and notify like Trezor native bluetooth transport', async () => {
    const {
      transport,
      device,
      logs,
      manager,
      write: writeCharacteristic,
      notify: notifyCharacteristic,
    } = createLink();
    await transport.connect('safe-7');

    const exchange = transport.exchange('safe-7', Uint8Array.from([1, 2, 3]));
    notifyCharacteristic.monitor.mock.calls[0][0](null, { value: 'BAUG' });

    await expect(exchange).resolves.toEqual(Uint8Array.from([4, 5, 6]));
    expect(manager.connectToDevice).toHaveBeenCalledWith('safe-7', {
      requestMTU: 247,
      timeout: 5000,
    });
    expect(device.discoverAllServicesAndCharacteristics).toHaveBeenCalled();
    expect(device.characteristicsForService).toHaveBeenCalledWith(TREZOR_BLE_UUIDS.service);
    expect(writeCharacteristic.writeWithResponse).toHaveBeenCalledWith(
      'UHJvb2Ygb2YgY29ubmVjdGlvbg==',
      expect.any(String)
    );
    expect(manager.writeCharacteristicWithResponseForDevice).not.toHaveBeenCalled();
    expect(writeCharacteristic.writeWithoutResponse).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String)
    );
    expect(writeCharacteristic.writeWithResponse.mock.calls[0][1]).not.toBe(
      writeCharacteristic.writeWithoutResponse.mock.calls[0][1]
    );
    const writtenBase64 = writeCharacteristic.writeWithoutResponse.mock.calls[0][0];
    const writtenBytes = Buffer.from(writtenBase64, 'base64');
    expect(writtenBytes).toHaveLength(244);
    expect(Array.from(writtenBytes.slice(0, 3))).toEqual([1, 2, 3]);
    expect(logs.map(log => log.event)).not.toEqual(
      expect.arrayContaining(['ble.write.chunk', 'ble.notify.data'])
    );
    expect(JSON.stringify(logs)).not.toContain('packetHex');
    expect(notifyCharacteristic.monitor).toHaveBeenCalledWith(expect.any(Function));
    expect(manager.monitorCharacteristicForDevice).not.toHaveBeenCalled();
  });

  it('waits for the BLE manager to reach PoweredOn before scanning', async () => {
    let scanned = false;
    const remove = jest.fn();
    const manager = {
      // ble-plx emits the current state asynchronously; simulate a fresh iOS
      // manager that starts Unknown then settles to PoweredOn.
      onStateChange: jest.fn((listener: (state: string) => void, _emitCurrentState?: boolean) => {
        void Promise.resolve().then(() => listener('Unknown'));
        void Promise.resolve().then(() => listener('PoweredOn'));
        return { remove };
      }),
      startDeviceScan: jest.fn((_services, _options, listener) => {
        scanned = true;
        listener(null, {
          id: 'safe-7',
          name: 'Trezor Safe 7',
          localName: 'Trezor Safe 7',
          serviceUUIDs: [TREZOR_BLE_UUIDS.service],
        });
      }),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    const result = await transport.scan();

    expect(manager.onStateChange).toHaveBeenCalledWith(expect.any(Function), true);
    expect(scanned).toBe(true);
    expect(remove).toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'safe-7',
        path: 'safe-7',
        name: 'Trezor Safe 7',
        serviceUUIDs: [TREZOR_BLE_UUIDS.service],
      },
    ]);
  });

  it('prefers fresh advertisement localName and keeps the latest duplicate scan result', async () => {
    const manager = {
      startDeviceScan: jest.fn((_services, _options, listener) => {
        listener(null, {
          id: 'safe-7',
          name: 'Trezor Safe 7 (9R2)',
          localName: 'Trezor Safe 7 (9R2)',
          serviceUUIDs: [TREZOR_BLE_UUIDS.service],
        });
        listener(null, {
          id: 'safe-7',
          name: 'Trezor Safe 7 (9R2)',
          localName: 'Trezor Safe 7 (5S4)',
          serviceUUIDs: [TREZOR_BLE_UUIDS.service],
        });
      }),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.scan()).resolves.toEqual([
      {
        id: 'safe-7',
        path: 'safe-7',
        name: 'Trezor Safe 7 (5S4)',
        serviceUUIDs: [TREZOR_BLE_UUIDS.service],
      },
    ]);
    expect(manager.startDeviceScan).toHaveBeenCalledWith(
      null,
      { allowDuplicates: true },
      expect.any(Function)
    );
  });

  it('scans without an OS UUID filter and keeps only devices advertising the Trezor service UUID', async () => {
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const manager = {
      startDeviceScan: jest.fn((_services, _options, listener) => {
        // A nearby non-Trezor device: must be filtered out.
        listener(null, {
          id: 'headphones',
          name: 'Buds',
          serviceUUIDs: ['0000180f-0000-1000-8000-00805f9b34fb'],
        });
        // No advertised service UUIDs: must be filtered out.
        listener(null, { id: 'unknown', name: 'whatever' });
        // A Trezor advertising the UUID in upper-case (iOS): must be kept.
        listener(null, {
          id: 'safe-7',
          localName: 'Trezor Safe 7 (9R2)',
          serviceUUIDs: [TREZOR_BLE_UUIDS.service.replace(/-/g, '').toUpperCase()],
        });
      }),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({
      manager,
      logger: entry => logs.push({ event: entry.event, data: entry.data }),
    });

    await expect(transport.scan()).resolves.toEqual([
      {
        id: 'safe-7',
        path: 'safe-7',
        name: 'Trezor Safe 7 (9R2)',
        serviceUUIDs: [TREZOR_BLE_UUIDS.service.replace(/-/g, '').toUpperCase()],
      },
    ]);
    expect(manager.startDeviceScan).toHaveBeenCalledWith(
      null,
      { allowDuplicates: true },
      expect.any(Function)
    );
  });

  it('preserves the Trezor service UUID when advertising omits local name', async () => {
    const manager = {
      startDeviceScan: jest.fn((_services, _options, listener) => {
        listener(null, {
          id: 'safe-7',
          serviceUUIDs: [TREZOR_BLE_UUIDS.service],
        });
      }),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.scan()).resolves.toEqual([
      {
        id: 'safe-7',
        path: 'safe-7',
        serviceUUIDs: [TREZOR_BLE_UUIDS.service],
      },
    ]);
  });

  it('connects using ble-plx cached device like Trezor native bluetooth transport', async () => {
    const scannedDevice = {
      ...createConnectedDevice('safe-7'),
      name: 'Trezor Safe 7 (9R2)',
      localName: 'Trezor Safe 7 (4I4)',
      isConnected: jest.fn().mockResolvedValue(false),
      connect: jest.fn().mockResolvedValue(createConnectedDevice('safe-7')),
    };
    const staleDevice = {
      ...createConnectedDevice('safe-7'),
      name: 'Trezor Safe 7 (9R2)',
      localName: 'Trezor Safe 7 (9R2)',
      isConnected: jest.fn().mockResolvedValue(false),
      connect: jest.fn(),
    };
    const manager = {
      startDeviceScan: jest.fn((_services, _options, listener) => {
        listener(null, scannedDevice);
      }),
      stopDeviceScan: jest.fn(),
      devices: jest.fn().mockResolvedValue([staleDevice]),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await transport.scan();
    await transport.connect('safe-7');

    expect(scannedDevice.connect).not.toHaveBeenCalled();
    expect(staleDevice.connect).toHaveBeenCalledWith({
      requestMTU: 247,
      timeout: 5000,
    });
    expect(manager.connectToDevice).not.toHaveBeenCalled();
  });

  it('uses connectedDevices before direct connectToDevice when no cached device exists', async () => {
    const connectedDevice = {
      ...createConnectedDevice('safe-7'),
      isConnected: jest.fn().mockResolvedValue(true),
    };
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      devices: jest.fn().mockResolvedValue([]),
      connectedDevices: jest.fn().mockResolvedValue([connectedDevice]),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await transport.connect('safe-7');

    expect(manager.connectedDevices).toHaveBeenCalledWith([TREZOR_BLE_UUIDS.service]);
    expect(manager.connectToDevice).not.toHaveBeenCalled();
  });

  it('reports missing BLE write characteristic as BleConnectFailed', async () => {
    const device = createConnectedDevice('safe-7', [
      createCharacteristic(TREZOR_BLE_UUIDS.notify),
      createCharacteristic(TREZOR_BLE_UUIDS.push),
    ]);
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockResolvedValue(device),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.connect('safe-7')).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      message: 'Trezor BLE write characteristic not found.',
    });
    expect(device.cancelConnection).toHaveBeenCalledTimes(1);
  });

  it('reports a stale OS bond (GATT_INSUF_AUTHENTICATION) as BleBondInvalid', async () => {
    const bondError = Object.assign(new Error('Device safe-7 was disconnected'), {
      errorCode: 201,
      attErrorCode: 5,
      reason: "Disconnected from MAC='XX' with status 5 (GATT_INSUF_AUTHENTICATION)",
    });
    const writeCharacteristic = {
      ...createCharacteristic(TREZOR_BLE_UUIDS.write),
      writeWithResponse: jest.fn().mockRejectedValue(bondError),
    };
    const device = createConnectedDevice('safe-7', [
      writeCharacteristic,
      createCharacteristic(TREZOR_BLE_UUIDS.notify),
      createCharacteristic(TREZOR_BLE_UUIDS.push),
    ]);
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockResolvedValue(device),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.connect('safe-7')).rejects.toMatchObject({
      code: HardwareErrorCode.BleBondInvalid,
    });
    expect(device.cancelConnection).toHaveBeenCalledTimes(1);
  });

  it('reports unsupported BLE push monitor as BleConnectFailed', async () => {
    const writeCharacteristic = createCharacteristic(TREZOR_BLE_UUIDS.write);
    const notifyCharacteristic = createCharacteristic(TREZOR_BLE_UUIDS.notify);
    const pushCharacteristic = {
      uuid: TREZOR_BLE_UUIDS.push,
      writeWithResponse: jest.fn().mockResolvedValue({}),
      writeWithoutResponse: jest.fn().mockResolvedValue({}),
    };
    const device = createConnectedDevice('safe-7', [
      writeCharacteristic,
      notifyCharacteristic,
      pushCharacteristic,
    ]);
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockResolvedValue(device),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.connect('safe-7')).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      message: 'Trezor BLE push characteristic does not support monitor.',
    });
  });

  it('rejects pending BLE reads on reset with standard DeviceDisconnected', async () => {
    const device = createConnectedDevice('safe-7');
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockResolvedValue(device),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });
    await transport.connect('safe-7');

    const pendingRead = transport.read('safe-7');
    transport.reset();

    await expect(pendingRead).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      message: 'Trezor BLE transport reset',
    });
  });

  it('cleans stale GATT state and reconnects without MTU when Android cancels MTU connect', async () => {
    const operationCancelled = Object.assign(new Error('Operation was cancelled'), {
      errorCode: 2,
    });
    const freshDevice = createConnectedDevice('safe-7');
    const cachedDevice = {
      ...createConnectedDevice('safe-7'),
      isConnected: jest.fn().mockResolvedValue(false),
      connect: jest.fn().mockRejectedValueOnce(operationCancelled),
    };
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      devices: jest.fn().mockResolvedValue([cachedDevice]),
      connectToDevice: jest.fn().mockResolvedValue(freshDevice),
      cancelDeviceConnection: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await transport.connect('safe-7');

    expect(cachedDevice.connect).toHaveBeenNthCalledWith(1, {
      requestMTU: 247,
      timeout: 5000,
    });
    expect(manager.cancelDeviceConnection).toHaveBeenCalledWith('safe-7');
    expect(manager.connectToDevice).toHaveBeenCalledWith('safe-7');
    expect(cachedDevice.connect).toHaveBeenCalledTimes(1);
  });

  // What the OS said, mapped once here; the connector and adapter only pass it on.
  describe('maps a native connect failure', () => {
    const managerFailingConnect = (error: unknown) => ({
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn().mockRejectedValue(error),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    });

    it.each([
      [
        'an iOS pairing that did not complete (ATT 15)',
        { attErrorCode: 15 },
        HardwareErrorCode.BlePairingTimeout,
      ],
      [
        'an Android pairing failure (GATT_AUTH_FAIL)',
        { androidErrorCode: 137 },
        HardwareErrorCode.BlePairingTimeout,
      ],
      ['a device the OS does not know', { errorCode: 204 }, HardwareErrorCode.DeviceNotFound],
      ['a connect timeout', { errorCode: 3 }, HardwareErrorCode.DeviceNotFound],
      ['an unidentified failure', { errorCode: 200 }, HardwareErrorCode.BleConnectFailed],
    ])('%s', async (_name, fields, code) => {
      const native = Object.assign(new Error('Device safe-7 connection failed'), fields);
      const transport = new RNBlePlxTrezorTransport({ manager: managerFailingConnect(native) });

      const error = await transport.connect('safe-7').catch((e: unknown) => e);
      expect(error).toMatchObject({ code, params: { nativeError: fields } });
      expect(error).not.toHaveProperty('params.nativeError.stack');
    });

    it('retries without MTU when the MTU request fails (206)', async () => {
      const mtuFailed = Object.assign(new Error('MTU change failed'), { errorCode: 206 });
      const manager = {
        ...managerFailingConnect(mtuFailed),
        connectToDevice: jest
          .fn()
          .mockRejectedValueOnce(mtuFailed)
          .mockResolvedValueOnce(createConnectedDevice('safe-7')),
      };
      const transport = new RNBlePlxTrezorTransport({ manager });

      await transport.connect('safe-7');
      expect(manager.connectToDevice).toHaveBeenLastCalledWith('safe-7');
    });
  });

  it.each(['notify', 'push'] as const)(
    'handles %s disconnect before the native watcher only once',
    async name => {
      const link = createLink();
      const { transport, device, watch, notify, expectReleased } = link;
      const disconnected = jest.fn();
      await transport.connect(device.id);
      transport.onDisconnect(device.id, disconnected);
      const onMonitor = link[name].monitor.mock.calls[0][0];
      const error = { errorCode: 2 };
      const first = transport.read(device.id);
      notify.monitor.mock.calls[0][0](error, null);
      await expect(first).rejects.toBe(error);
      expect(disconnected).not.toHaveBeenCalled();
      const pending = transport.read(device.id, 50);
      onMonitor({ errorCode: 201 }, null);
      await expect(pending).rejects.toMatchObject({ code: HardwareErrorCode.DeviceDisconnected });
      expect(disconnected).toHaveBeenCalledTimes(1);
      watch.mock.calls[0][1](null, null);
      onMonitor({ errorCode: 201 }, null);
      expect(disconnected).toHaveBeenCalledTimes(1);
      expect(device.cancelConnection).not.toHaveBeenCalled();
      expectReleased();
    }
  );

  it('clears the connected session on GATT write failure without replay', async () => {
    const { transport, connector, device, write, expectReleased } = createLink();
    const ble = connector(
      async () => ({ vendor: 'trezor.io', device_id: device.id }),
      () => transport.write(device.id, Uint8Array.of(1))
    );
    await ble.connect(device.id);
    write.writeWithoutResponse.mockRejectedValueOnce(new Error('lost'));
    const refresh = () => ble.call(device.id, 'getFeatures', { refresh: true });
    await expect(refresh()).resolves.toMatchObject({
      success: false,
      error: { code: HardwareErrorCode.DeviceDisconnected },
    });
    await expect(refresh()).resolves.toMatchObject({
      success: false,
      error: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(write.writeWithoutResponse).toHaveBeenCalledTimes(1);
    expect(device.cancelConnection).toHaveBeenCalledTimes(1);
    expectReleased();
  });

  it('removes only the failed exchange reader and its timer', async () => {
    const { device, transport, notify, write } = createLink();
    await transport.connect(device.id);
    timerJest.useFakeTimers({ doNotFake: ['performance'] });
    try {
      const before = transport.read(device.id, 10_000);
      write.writeWithoutResponse.mockRejectedValueOnce(new Error('write failed'));
      await expect(transport.exchange(device.id, Uint8Array.of(1))).rejects.toMatchObject({
        code: HardwareErrorCode.DeviceDisconnected,
      });
      expect(timerJest.getTimerCount()).toBe(1);
      const after = transport.read(device.id);
      notify.monitor.mock.calls[0][0](null, { value: 'AQ==' });
      notify.monitor.mock.calls[0][0](null, { value: 'Ag==' });
      await expect(before).resolves.toEqual(Uint8Array.of(1));
      await expect(after).resolves.toEqual(Uint8Array.of(2));
      expect(timerJest.getTimerCount()).toBe(0);
    } finally {
      timerJest.useRealTimers();
    }
  });

  it('reports a failed write mid-session as a lost link', async () => {
    const { transport, write: writeCharacteristic } = createLink();
    await transport.connect('safe-7');
    writeCharacteristic.writeWithoutResponse.mockRejectedValue(
      Object.assign(new Error('write failed'), { errorCode: 401 })
    );

    await expect(transport.write('safe-7', new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      params: { connectId: 'safe-7', nativeError: { errorCode: 401 } },
    });
  });

  it.each([
    ['PoweredOff', 'bluetoothTurnedOff'],
    ['Unsupported', undefined],
  ])('reports the recovery reason for %s', async (state, permissionDeniedReason) => {
    const manager = {
      onStateChange: jest.fn((listener: (state: string) => void) => {
        void Promise.resolve().then(() => listener(state));
        return { remove: jest.fn() };
      }),
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      connectToDevice: jest.fn(),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.connect('safe-7')).rejects.toMatchObject({
      code:
        state === 'Unsupported'
          ? HardwareErrorCode.TransportNotAvailable
          : HardwareErrorCode.DevicePermissionDenied,
      params: {
        ...(permissionDeniedReason ? { permissionDeniedReason } : {}),
        bluetoothState: state,
      },
    });
  });

  it('reports cached device GATT disconnect during no-MTU fallback as DeviceDisconnected', async () => {
    const operationCancelled = Object.assign(new Error('Operation was cancelled'), {
      errorCode: 2,
    });
    const gattDisconnected = Object.assign(new Error('Device safe-7 was disconnected'), {
      errorCode: 201,
      androidErrorCode: 133,
      reason: "Disconnected from MAC='XX:XX:XX:XX:XX:XX' with status 133 (GATT_ERROR)",
    });
    const cachedDevice = {
      ...createConnectedDevice('safe-7'),
      isConnected: jest.fn().mockResolvedValue(false),
      connect: jest.fn().mockRejectedValueOnce(operationCancelled),
    };
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      devices: jest.fn().mockResolvedValue([cachedDevice]),
      connectToDevice: jest.fn().mockRejectedValue(gattDisconnected),
      cancelDeviceConnection: jest.fn(),
      writeCharacteristicWithResponseForDevice: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithoutResponseForDevice: jest.fn().mockResolvedValue({}),
      monitorCharacteristicForDevice: jest.fn(() => ({ remove: jest.fn() })),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    await expect(transport.connect('safe-7')).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      message: 'Trezor BLE device disconnected during connect: safe-7',
    });
  });

  it('defaults direct read() to 10s while post-init THP reads wait past 10s (#15026) and removes only an aborted waiter', async () => {
    const { device, transport, notify } = createLink();
    let byteTransportRef!: { read: (signal?: AbortSignal) => Promise<Buffer> };
    const ble = new TrezorRnBleConnector({
      transportFactory: async () => transport,
      deviceSessionFactory: ({ transport: bt }) => {
        byteTransportRef = bt;
        return {
          initialize: async () => ({ vendor: 'trezor.io', device_id: device.id, model: 'T3W1' }),
          call: jest.fn(),
        } as never;
      },
    });
    await ble.connect(device.id);
    timerJest.useFakeTimers({ doNotFake: ['performance'] });
    try {
      const thpRead = byteTransportRef.read();
      expect(timerJest.getTimerCount()).toBe(0);
      timerJest.advanceTimersByTime(60_000);

      const ac = new AbortController();
      const abortedWaiter = byteTransportRef.read(ac.signal);
      const legacyDefaultRead = transport.read(device.id);
      ac.abort(new Error('waiter-cancelled'));
      await expect(abortedWaiter).rejects.toThrow('waiter-cancelled');

      notify.monitor.mock.calls[0][0](null, { value: 'AQ==' });
      await expect(thpRead).resolves.toEqual(Buffer.from([1]));

      timerJest.advanceTimersByTime(10_000);
      await expect(legacyDefaultRead).rejects.toMatchObject({
        code: HardwareErrorCode.OperationTimeout,
        origin: 'transport',
      });
    } finally {
      timerJest.useRealTimers();
    }
  });

  it('retires dead notify monitor on non-201, non-cancel error with TransportError', async () => {
    const { transport, device, notify, expectReleased } = createLink();
    const disconnected = jest.fn();
    await transport.connect(device.id);
    transport.onDisconnect(device.id, disconnected);

    const pending = transport.read(device.id);
    notify.monitor.mock.calls[0][0]({ errorCode: 400, message: 'GATT notify error' }, null);

    await expect(pending).rejects.toMatchObject({
      code: HardwareErrorCode.TransportError,
      params: { connectId: device.id, nativeError: { errorCode: 400 } },
    });
    expect(disconnected).toHaveBeenCalledTimes(1);
    expectReleased();
    await expect(transport.read(device.id)).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
    });
  });

  it('skips MTU-fallback cancelDeviceConnection when a newer connect generation owns the device', async () => {
    let rejectFirstConnect!: (err: unknown) => void;
    const staleDevice = {
      ...createConnectedDevice('safe-7'),
      isConnected: jest.fn().mockResolvedValue(false),
      connect: jest.fn().mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstConnect = reject;
          })
      ),
    };
    const freshDevice = createConnectedDevice('safe-7');
    const manager = {
      startDeviceScan: jest.fn(),
      stopDeviceScan: jest.fn(),
      devices: jest.fn().mockResolvedValueOnce([staleDevice]).mockResolvedValueOnce([]),
      connectToDevice: jest.fn().mockResolvedValue(freshDevice),
      cancelDeviceConnection: jest.fn().mockResolvedValue({}),
      writeCharacteristicWithResponseForDevice: jest.fn(),
      monitorCharacteristicForDevice: jest.fn(),
      destroy: jest.fn(),
    };
    const transport = new RNBlePlxTrezorTransport({ manager });

    const first = transport.connect('safe-7');
    await new Promise(resolve => setTimeout(resolve, 350));
    const second = transport.connect('safe-7');
    rejectFirstConnect(Object.assign(new Error('MTU failed'), { errorCode: 206 }));

    await expect(first).rejects.toMatchObject({ code: HardwareErrorCode.DeviceDisconnected });
    await expect(second).resolves.toMatchObject({ id: 'safe-7' });
    expect(manager.cancelDeviceConnection).not.toHaveBeenCalled();
  });

  it('reset() only calls manager.destroy() when ownsManager is true', () => {
    const external = createLink();
    external.transport.reset();
    expect(external.manager.destroy).not.toHaveBeenCalled();

    const ownedManager = createLink().manager;
    const owned = new RNBlePlxTrezorTransport({ manager: ownedManager, ownsManager: true });
    owned.reset();
    expect(ownedManager.destroy).toHaveBeenCalledTimes(1);
  });

  it('bounds stalled RN BLE writes (5s init / 10s post-init) and aborts on cancel (#3)', async () => {
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const { transport, manager, device, write } = createLink();
    const cancelTransaction = jest.fn().mockResolvedValue(undefined);
    (manager as { cancelTransaction?: typeof cancelTransaction }).cancelTransaction =
      cancelTransaction;
    write.writeWithoutResponse.mockImplementation(() => new Promise(() => undefined));
    timerJest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    try {
      const initBle = new TrezorRnBleConnector({
        transportFactory: async () => transport,
        deviceSessionFactory: ({ transport: bt }) =>
          ({
            initialize: async () => {
              await bt.write(Buffer.of(1));
              return { vendor: 'trezor.io', device_id: device.id };
            },
          } as never),
      });
      const initPending = initBle.connect(device.id);
      await flush();
      timerJest.advanceTimersByTime(300);
      await flush();
      timerJest.advanceTimersByTime(5_000);
      await expect(initPending).rejects.toMatchObject({
        code: HardwareErrorCode.OperationTimeout,
        origin: 'transport',
      });
      expect(cancelTransaction).toHaveBeenCalledTimes(1);

      let btRef!: { write: (chunk: Buffer) => Promise<void> };
      const postBle = new TrezorRnBleConnector({
        transportFactory: async () => transport,
        deviceSessionFactory: ({ transport: bt }) => {
          btRef = bt;
          return {
            initialize: async () => ({ vendor: 'trezor.io', device_id: device.id }),
          } as never;
        },
      });
      const connecting = postBle.connect(device.id);
      await flush();
      timerJest.advanceTimersByTime(300);
      await connecting;
      const postTimeout = btRef.write(Buffer.of(2));
      timerJest.advanceTimersByTime(10_000);
      await expect(postTimeout).rejects.toMatchObject({
        code: HardwareErrorCode.OperationTimeout,
        origin: 'transport',
      });
      const postCancel = btRef.write(Buffer.of(3));
      await postBle.cancel(device.id);
      await expect(postCancel).rejects.toMatchObject({ code: HardwareErrorCode.UserAborted });
    } finally {
      timerJest.useRealTimers();
    }
  });
});
