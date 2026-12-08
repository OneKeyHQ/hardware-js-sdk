import { DevicePool } from '../src/device/DevicePool';
import { Device } from '../src/device/Device';
import { DEVICE } from '../src/events';
import TransportManager from '../src/data-manager/TransportManager';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

describe('DevicePool state lifecycle', () => {
  beforeEach(() => {
    DevicePool.dispose();
  });

  afterEach(() => {
    DevicePool.dispose();
  });

  test.each([false, true])(
    'reads V1 discovery state without restarting on-device setup (cached: %s)',
    async cached => {
      const descriptor = {
        path: 'classic-usb',
        id: 'classic-usb',
        name: 'Classic 1S',
        commType: 'webusb' as const,
        protocolType: 'V1' as const,
        debug: false,
      };
      const device = Device.fromDescriptor(descriptor);
      let onDeviceSetupActive = true;
      const initialize = jest.spyOn(device, 'initialize').mockImplementation(() => {
        onDeviceSetupActive = false;
        return Promise.resolve();
      });
      const readFeatures = jest.spyOn(device, 'getFeatures').mockImplementation(() => {
        device.features = {
          protocol: 'V1',
          deviceType: 'classic',
          deviceId: 'classic-identity',
          serialNo: descriptor.path,
          initialized: false,
          mode: 'notInitialized',
        } as NonNullable<Device['features']>;
        return Promise.resolve(device.features);
      });
      jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);
      jest.spyOn(device, 'connect').mockResolvedValue(true);
      jest.spyOn(device, 'acquire').mockResolvedValue(true);
      const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);
      const reconfigure = jest.spyOn(TransportManager, 'reconfigure').mockResolvedValue(undefined);
      if (cached) DevicePool.devicesCache = { [descriptor.path]: device };

      try {
        for (let scan = 0; scan < 2; scan++) {
          const result = await DevicePool.getDevices([descriptor], descriptor.path, {
            forceProtocolDetection: true,
            refreshRuntimeState: true,
          });
          expect(result.deviceList).toEqual([device]);
        }
        expect(onDeviceSetupActive).toBe(true);
        expect(initialize).not.toHaveBeenCalled();
        expect(readFeatures).toHaveBeenCalledTimes(2);
        expect(reconfigure).toHaveBeenCalledWith(device.features);
        expect(reconfigure).toHaveBeenCalledTimes(2);
        expect(release).toHaveBeenCalledTimes(2);
        expect(device.toMessageObject()).toMatchObject({
          deviceId: 'classic-identity',
          mode: 'notInitialized',
          features: { initialized: false },
        });
        await device.run(() => Promise.resolve());
        expect(initialize).toHaveBeenCalledTimes(1);
      } finally {
        jest.restoreAllMocks();
      }
    }
  );

  test.each(['features', 'schema'] as const)(
    'releases V1 discovery after a failed %s read without sending Initialize',
    async failureStage => {
      const device = new Device({
        path: 'classic-usb',
        id: 'classic-usb',
        name: 'Classic 1S',
        commType: 'webusb',
        protocolType: 'V1',
        debug: false,
      });
      const readError = new Error('discovery failed');
      jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);
      jest.spyOn(device, 'connect').mockResolvedValue(true);
      const initialize = jest.spyOn(device, 'initialize').mockResolvedValue(undefined);
      const readFeatures = jest.spyOn(device, 'getFeatures').mockResolvedValue(undefined);
      const reconfigure = jest.spyOn(TransportManager, 'reconfigure').mockResolvedValue(undefined);
      if (failureStage === 'features') readFeatures.mockRejectedValue(readError);
      else reconfigure.mockRejectedValue(readError);
      const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);

      try {
        await expect(
          DevicePool.getDevices([device.originalDescriptor], 'classic-usb', {
            forceProtocolDetection: true,
            refreshRuntimeState: true,
          })
        ).rejects.toBe(readError);
        expect(initialize).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
      } finally {
        jest.restoreAllMocks();
      }
    }
  );

  test('refreshes runtime state for a cached Protocol V2 discovery result', async () => {
    const descriptor = { path: 'pro2-path', protocolType: 'V2' } as any;
    const getDeviceState = jest.fn().mockResolvedValue({ status: { mode: 'normal' } });
    const device = {
      originalDescriptor: descriptor,
      updateDescriptor: jest.fn(),
      isProtocolV2: () => true,
      getDeviceState,
      run: jest.fn(async (callback: () => Promise<void>) => callback()),
    } as any;
    DevicePool.devicesCache = { 'pro2-id': device };

    await DevicePool.getDevices([descriptor], 'pro2-id', {
      connectProtocol: 'V2',
      refreshRuntimeState: true,
    });

    expect(device.run).toHaveBeenCalledTimes(1);
    expect(getDeviceState).toHaveBeenNthCalledWith(1, { refreshSections: ['status'] });
    expect(getDeviceState).toHaveBeenNthCalledWith(2, { refreshSections: ['settings'] });
  });

  test('refreshes Protocol V2 discovery state without legacy-specific options', async () => {
    const getDeviceState = jest.fn().mockResolvedValue({ status: { mode: 'bootloader' } });
    const run = jest.fn(async (callback: () => Promise<void>) => callback());
    const device = {
      isProtocolV2: () => true,
      getDeviceState,
      run,
    } as any;

    await (DevicePool as any)._refreshRuntimeState(device, {
      refreshRuntimeState: true,
    });

    expect(run).toHaveBeenCalledWith(expect.any(Function), {
      connectProtocol: undefined,
      forceProtocolDetection: undefined,
    });
    expect(getDeviceState).toHaveBeenNthCalledWith(1, {
      refreshSections: ['status'],
    });
    expect(getDeviceState).toHaveBeenNthCalledWith(2, {
      refreshSections: ['settings'],
    });
  });

  test('actively re-detects a cached device when protocol detection is forced', async () => {
    const descriptor = { path: 'cached-path', protocolType: 'V1' } as any;
    const device = Device.fromDescriptor(descriptor);
    const acquire = jest.spyOn(device, 'acquire').mockImplementation(() => {
      device.originalDescriptor.protocolType = 'V2';
      return Promise.resolve(true);
    });
    const initialize = jest.spyOn(device, 'initialize').mockResolvedValue(undefined);
    const getFeatures = jest.spyOn(device, 'getFeatures');
    const getDeviceState = jest.spyOn(device, 'getDeviceState').mockResolvedValue({
      status: { mode: 'normal' },
    } as Awaited<ReturnType<Device['getDeviceState']>>);
    const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);
    DevicePool.devicesCache = { 'cached-id': device };

    const result = await DevicePool.getDevices([descriptor], 'cached-id', {
      forceProtocolDetection: true,
      refreshRuntimeState: true,
    });

    expect(acquire).toHaveBeenCalledWith(undefined, { forceProtocolDetection: true });
    expect(initialize).toHaveBeenCalledWith({
      forceProtocolDetection: true,
      refreshRuntimeState: true,
    });
    expect(getFeatures).not.toHaveBeenCalled();
    expect(getDeviceState).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
    expect(device.originalDescriptor.protocolType).toBe('V2');
    expect(result.deviceList).toEqual([device]);
  });

  test.each([
    ['V1', undefined],
    ['V1', 'wipe-path'],
    ['V2', undefined],
    ['V2', 'wipe-path'],
  ] as const)('rediscovers a wiped %s device with connect id %s', async (protocol, connectId) => {
    const descriptor = { path: 'wipe-path', protocolType: protocol } as never;
    const device = Device.fromDescriptor(descriptor);
    device.features = {
      protocol,
      deviceType: protocol === 'V2' ? 'pro2' : 'classic',
      deviceId: 'old-device-id',
      serialNo: 'wipe-path',
      initialized: true,
      mode: 'normal',
    } as never;
    DevicePool.devicesCache = { 'wipe-path': device };
    device.invalidateAfterWipe();
    expect(device.toMessageObject()).toBeNull();
    const connect = jest.spyOn(device, 'connect').mockResolvedValue(true);
    const initialize = jest.spyOn(device, 'initialize').mockImplementation(() => {
      device.features = {
        protocol,
        deviceType: protocol === 'V2' ? 'pro2' : 'classic',
        deviceId: 'new-device-id',
        serialNo: 'wipe-path',
        initialized: false,
        mode: 'notInitialized',
      } as never;
      return Promise.resolve();
    });
    const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);

    try {
      const result = await DevicePool.getDevices([descriptor], connectId);
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(result.deviceList[0].toMessageObject()).toMatchObject({
        deviceId: 'new-device-id',
        mode: 'notInitialized',
        features: { initialized: false },
      });
      await DevicePool.getDevices([descriptor], connectId);
      expect(initialize).toHaveBeenCalledTimes(1);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('keeps a discovered device when its Protocol V2 label cannot be read', async () => {
    const labelError = new Error('settings unavailable');
    const getDeviceState = jest
      .fn()
      .mockResolvedValueOnce({ status: { mode: 'normal' } })
      .mockRejectedValueOnce(labelError);
    const device = {
      isProtocolV2: () => true,
      getDeviceState,
      run: jest.fn(async (callback: () => Promise<void>) => callback()),
    } as any;

    await expect(
      (DevicePool as any)._refreshRuntimeState(device, { refreshRuntimeState: true })
    ).resolves.toBeUndefined();
    expect(getDeviceState).toHaveBeenCalledTimes(2);
  });

  test('uses the disconnected descriptor and invalidates its cached state', () => {
    const descriptor = { path: 'pro2-path', protocolType: 'V2' } as any;
    const device = {
      originalDescriptor: descriptor,
      markTransportDisconnected: jest.fn(),
    } as any;
    DevicePool.devicesCache = { 'pro2-id': device };
    DevicePool.disconnectPool = [descriptor];
    const onDisconnect = jest.fn();
    DevicePool.emitter.on(DEVICE.DISCONNECT, onDisconnect);

    (DevicePool as any)._sendDisconnectMessage();

    expect(device.markTransportDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledWith(device);
    expect(DevicePool.disconnectPool).toEqual([]);
  });

  test('preserves shared listeners when resetting cached device state', () => {
    const listener = jest.fn();
    DevicePool.emitter.on(DEVICE.CONNECT, listener);
    DevicePool.devicesCache = { stale: {} as Device };

    DevicePool.resetState();
    DevicePool.emitter.emit(DEVICE.CONNECT, { path: 'next-device' });

    expect(DevicePool.devicesCache).toEqual({});
    expect(listener).toHaveBeenCalledWith({ path: 'next-device' });
  });

  test('releases a newly created device when initialization fails', async () => {
    const descriptor = { path: 'pro2-path', protocolType: 'V2' } as any;
    const release = jest.fn().mockResolvedValue(undefined);
    const device = {
      connect: jest.fn().mockResolvedValue(true),
      initialize: jest.fn().mockRejectedValue(new Error('initialize failed')),
      release,
    } as any;
    const fromDescriptor = jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);

    try {
      await expect((DevicePool as any)._createDevice(descriptor)).rejects.toThrow(
        'initialize failed'
      );
    } finally {
      fromDescriptor.mockRestore();
    }

    expect(release).toHaveBeenCalledTimes(1);
  });

  test('releases the cached device before surfacing a runtime refresh error', async () => {
    const refreshError = new Error('status failed');
    let callbackRejected = false;
    const device = {
      isProtocolV2: () => true,
      getDeviceState: jest.fn().mockRejectedValue(refreshError),
      run: jest.fn(async (callback: () => Promise<void>) => {
        try {
          await callback();
        } catch {
          callbackRejected = true;
        }
      }),
    } as any;

    await expect(
      (DevicePool as any)._refreshRuntimeState(device, { refreshRuntimeState: true })
    ).rejects.toBe(refreshError);
    expect(callbackRejected).toBe(false);
  });

  test('releases an acquired device when reinitialization fails', async () => {
    const device = Device.fromDescriptor({ path: 'pro2-path', protocolType: 'V2' } as any);
    (device as any).commands = { disposed: true };
    jest.spyOn(device, 'acquire').mockResolvedValue(true);
    jest.spyOn(device, 'initialize').mockRejectedValue(new Error('reinitialize failed'));
    const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);

    await expect(device.run(jest.fn().mockResolvedValue(undefined))).rejects.toThrow(
      'reinitialize failed'
    );

    expect(release).toHaveBeenCalledTimes(1);
  });

  test('forwards onlyConnectBleDevice and abortSignal in _createDevice and skips initialize', async () => {
    const descriptor = { path: 'classic-path', commType: 'ble' } as any;
    const abortController = new AbortController();
    const connect = jest.fn().mockResolvedValue(true);
    const initialize = jest.fn().mockResolvedValue(undefined);
    const release = jest.fn().mockResolvedValue(undefined);
    const device = {
      connect,
      initialize,
      release,
    } as any;
    const fromDescriptor = jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);

    try {
      await expect(
        (DevicePool as any)._createDevice(descriptor, {
          onlyConnectBleDevice: true,
          abortSignal: abortController.signal,
        })
      ).resolves.toBe(device);
    } finally {
      fromDescriptor.mockRestore();
    }

    expect(connect).toHaveBeenCalledWith(undefined, {
      onlyConnectBleDevice: true,
      abortSignal: abortController.signal,
    });
    expect(initialize).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
