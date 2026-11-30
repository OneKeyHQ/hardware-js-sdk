import transport, { PROTOCOL_V2_CHANNEL_BLE_UART, bytesToHex } from '@onekeyfe/hd-transport';
import {
  EBleDisconnectReason,
  ERRORS,
  HardwareErrorCode,
  createDeferred,
} from '@onekeyfe/hd-shared';
import EventEmitter from 'events';

import ElectronBleTransport from '../src/electron-ble-transport';

const { ProtocolV1, ProtocolV2, parseConfigure } = transport;

const protocolV1Schema = {
  nested: {
    Initialize: {
      fields: {},
    },
    GetFeatures: {
      fields: {},
    },
    Success: {
      fields: {
        message: {
          type: 'string',
          id: 1,
        },
      },
    },
    MessageType: {
      values: {
        MessageType_Initialize: 1,
        MessageType_Success: 2,
        MessageType_GetFeatures: 55,
      },
    },
  },
};

const protocolV2Schema = {
  nested: {
    ProtocolInfoRequest: {
      fields: {},
    },
    ProtocolInfo: {
      fields: {
        version: {
          type: 'uint32',
          id: 1,
        },
        supported_messages: {
          rule: 'repeated',
          type: 'uint32',
          id: 2,
          options: {
            packed: false,
          },
        },
        protobuf_definition: {
          type: 'string',
          id: 3,
        },
      },
    },
    Ping: {
      fields: {
        message: {
          type: 'string',
          id: 1,
        },
      },
    },
    Success: {
      fields: {
        message: {
          type: 'string',
          id: 1,
        },
      },
    },
    Failure: {
      fields: {
        code: {
          type: 'FailureType',
          id: 1,
        },
        message: {
          type: 'string',
          id: 2,
        },
      },
    },
    FailureType: {
      values: {
        Failure_ProcessError: 5,
      },
    },
    MessageType: {
      values: {
        MessageType_Failure: 3,
        MessageType_ProtocolInfoRequest: 60200,
        MessageType_ProtocolInfo: 60201,
        MessageType_Ping: 60206,
        MessageType_Success: 60207,
      },
    },
  },
};

const schemas = {
  protocolV1: parseConfigure(protocolV1Schema),
  protocolV2: parseConfigure(protocolV2Schema),
};

jest.setTimeout(10_000);

const createLogger = () => ({
  debug: jest.fn(),
  error: jest.fn(),
});

const createNobleBle = (device = { id: 'flaky-pro2-id', name: 'Unknown BLE Device' }) => ({
  enumerate: jest.fn(() => Promise.resolve([device])),
  getDevice: jest.fn(() => Promise.resolve(device)),
  connect: jest.fn(() => Promise.resolve()),
  disconnect: jest.fn(() => Promise.resolve()),
  subscribe: jest.fn(() => Promise.resolve()),
  unsubscribe: jest.fn(() => Promise.resolve()),
  write: jest.fn(() => Promise.resolve()),
  onNotification: jest.fn(() => jest.fn()),
  onMtuChanged: jest.fn(() => jest.fn()),
  onDeviceDisconnected: jest.fn(() => jest.fn()),
  checkAvailability: jest.fn(() =>
    Promise.resolve({
      available: true,
      state: 'poweredOn',
      unsupported: false,
      initialized: true,
    })
  ),
});

const configureTransport = (
  nobleBle: ReturnType<typeof createNobleBle>,
  emitter?: EventEmitter
) => {
  (global as any).window = {
    desktopApi: {
      nobleBle,
    },
  };

  const transport = new ElectronBleTransport();
  transport.init(createLogger(), emitter);
  transport.configure(protocolV1Schema);
  transport.configureProtocolV2(protocolV2Schema);
  return transport;
};

/**
 * Wire the mock so acquire()'s Protocol V2 probe gets an answer. Without it
 * detectProtocol throws and the test never reaches the disconnect behaviour.
 */
const echoProtocolV2 = (nobleBle: ReturnType<typeof createNobleBle>, deviceId: string) => {
  let notificationHandler: ((id: string, data: string) => void) | undefined;
  nobleBle.onNotification.mockImplementation(handler => {
    notificationHandler = handler;
    return jest.fn();
  });
  let responseSeq = 0;
  nobleBle.write.mockImplementation(() => {
    responseSeq += 1;
    const response = ProtocolV2.encodeFrame(
      schemas,
      'Success',
      { message: 'ok' },
      { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
    );
    setTimeout(() => notificationHandler?.(deviceId, bytesToHex(response)), 0);
    return Promise.resolve();
  });
};

describe('ElectronBleTransport protocol detection', () => {
  afterEach(() => {
    delete (global as any).window;
    jest.clearAllMocks();
  });

  test.each([
    { errorCode: HardwareErrorCode.BleLocationError, message: 'Permission denied' },
    { code: HardwareErrorCode.BleLocationError },
    { message: 'Bluetooth unauthorized' },
  ])('preserves Bluetooth permission failures from the native bridge: %j', async error => {
    const nobleBle = createNobleBle();
    nobleBle.enumerate.mockRejectedValueOnce(error);
    const bleTransport = configureTransport(nobleBle);

    await expect(bleTransport.enumerate()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleLocationError,
    });
  });

  test('passes the advertised color from the native bridge into the descriptor', async () => {
    const nobleBle = createNobleBle();
    nobleBle.enumerate.mockResolvedValueOnce([
      { id: 'colored-pro2-id', name: 'Pro 2 A1B2', bleColorCode: 'B' },
      { id: 'legacy-pro2-id', name: 'Pro 2 C3D4' },
    ] as never);
    const bleTransport = configureTransport(nobleBle);

    await expect(bleTransport.enumerate()).resolves.toEqual([
      {
        id: 'colored-pro2-id',
        name: 'Pro 2 A1B2',
        path: 'colored-pro2-id',
        debug: false,
        commType: 'electron-ble',
        bleColorCode: 'B',
      },
      {
        id: 'legacy-pro2-id',
        name: 'Pro 2 C3D4',
        path: 'legacy-pro2-id',
        debug: false,
        commType: 'electron-ble',
      },
    ]);
  });

  test('does not treat an error envelope from a legacy preload as a successful connect', async () => {
    const device = { id: 'legacy-error-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.connect.mockResolvedValue({
      type: 'NobleBleIpcError',
      success: false,
      error: {
        name: 'HardwareError',
        message: 'Bluetooth connection failed',
        errorCode: HardwareErrorCode.BleConnectedError,
      },
    } as never);
    const bleTransport = configureTransport(nobleBle);

    await expect(
      bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleConnectedError,
    });
    expect(nobleBle.subscribe).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('cancels a pending native connect acquire has not registered yet', async () => {
    const device = { id: 'pending-connect-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    // Never calls back: the field case the Core acquire deadline has to break.
    nobleBle.connect.mockImplementation(
      () =>
        new Promise<void>(() => {
          // intentionally never settles
        })
    );
    const bleTransport = configureTransport(nobleBle) as any;

    const pendingAcquire = bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    pendingAcquire.catch(() => undefined);
    await new Promise(resolve => {
      setTimeout(resolve, 10);
    });

    // What the deadline / user abort calls. connectedDevices is still empty
    // here, so this only works because the acquire is tracked as in flight.
    await bleTransport.disconnect(device.id);

    expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('leaves a kept-alive link up when a released device is disconnected', async () => {
    const device = { id: 'kept-alive-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle) as any;

    // No acquire in flight and nothing in connectedDevices: the link was
    // released logically and belongs to the main-process keep-alive timer.
    // The routine post-call cancel must not cost the next call a cold connect.
    await bleTransport.disconnect(device.id);

    expect(nobleBle.disconnect).not.toHaveBeenCalled();
    expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'forwards the existing keepSession=%s release intent to native',
    async keepSession => {
      const device = { id: 'release-intent-pro2-id', name: 'OneKey Pro 2' };
      const release = jest.fn().mockResolvedValue(undefined);
      const nobleBle = { ...createNobleBle(device), release };
      echoProtocolV2(nobleBle, device.id);
      const bleTransport = configureTransport(nobleBle);
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });

      await bleTransport.release(device.id, false, keepSession);

      expect(release).toHaveBeenCalledWith(device.id, keepSession);
      expect(nobleBle.disconnect).not.toHaveBeenCalled();
      expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
    }
  );

  test.each(['Pro 2', 'Neo'])(
    'reuses the connection, subscription and V2 sequence for %s after release',
    async name => {
      const device = { id: 'retained-v2-id', name };
      const release = jest.fn().mockResolvedValue(undefined);
      const nobleBle = { ...createNobleBle(device), release };
      echoProtocolV2(nobleBle, device.id);
      const bleTransport = configureTransport(nobleBle);
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await bleTransport.call(device.id, 'Ping', { message: 'before-release' });
      const notifyCleanup = nobleBle.onNotification.mock.results[0].value;

      try {
        await bleTransport.release(device.id, false, true);
        expect(bleTransport.getProtocolType(device.id)).toBe('V2');
        expect(notifyCleanup).not.toHaveBeenCalled();
        await expect(
          bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
        ).resolves.toMatchObject({ uuid: device.id, protocolType: 'V2' });
        await expect(
          bleTransport.call(device.id, 'Ping', { message: 'after-release' })
        ).resolves.toMatchObject({ type: 'Success' });

        // Reuse renews the kept-alive link in main without resubscribing.
        expect(nobleBle.connect).toHaveBeenCalledTimes(2);
        expect(nobleBle.subscribe).toHaveBeenCalledTimes(1);
        expect(nobleBle.onNotification).toHaveBeenCalledTimes(1);
        expect(nobleBle.onMtuChanged).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith(device.id, true);
        expect(
          nobleBle.write.mock.calls.map(([, hex]) => Number.parseInt(hex.slice(12, 14), 16))
        ).toEqual([1, 2, 3]);
      } finally {
        await bleTransport.disconnect(device.id);
      }
      expect(notifyCleanup).toHaveBeenCalledTimes(1);
      expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    }
  );

  test.each(['Pro 2', 'Neo'])(
    'retains %s V2 subscription while forwarding keepSession=false for idle disconnect',
    async name => {
      const device = { id: 'retained-idle-v2-id', name };
      const release = jest.fn().mockResolvedValue(undefined);
      const nobleBle = { ...createNobleBle(device), release };
      echoProtocolV2(nobleBle, device.id);
      const bleTransport = configureTransport(nobleBle);
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await bleTransport.call(device.id, 'Ping', { message: 'before-release' });
      const notifyCleanup = nobleBle.onNotification.mock.results[0].value;

      try {
        await bleTransport.release(device.id, false, false, { retainLink: true });
        expect(release).toHaveBeenCalledWith(device.id, false);
        expect(bleTransport.getProtocolType(device.id)).toBe('V2');
        expect(notifyCleanup).not.toHaveBeenCalled();

        await expect(
          bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
        ).resolves.toMatchObject({ uuid: device.id, protocolType: 'V2' });
        await expect(
          bleTransport.call(device.id, 'Ping', { message: 'within-idle-window' })
        ).resolves.toMatchObject({ type: 'Success' });

        // Reuse renews the kept-alive link in main without resubscribing.
        expect(nobleBle.connect).toHaveBeenCalledTimes(2);
        expect(nobleBle.subscribe).toHaveBeenCalledTimes(1);
        expect(
          nobleBle.write.mock.calls.map(([, hex]) => Number.parseInt(hex.slice(12, 14), 16))
        ).toEqual([1, 2, 3]);

        // Once the main-process 20s idle timer drops the link, retained state is cleared.
        await bleTransport.release(device.id, false, false, { retainLink: true });
        const disconnectHandler = nobleBle.onDeviceDisconnected.mock.calls[0][0];
        disconnectHandler({ ...device, reason: EBleDisconnectReason.IdleKeepAlive });
        expect(notifyCleanup).toHaveBeenCalledTimes(1);
        expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
      } finally {
        await bleTransport.disconnect(device.id);
      }
    }
  );

  test.each(['ordinary release', 'onclose', 'forced probe'])(
    'does not retain renderer state for %s',
    async mode => {
      const device = { id: 'release-fallback-id', name: 'Pro 2' };
      const nobleBle = createNobleBle(device);
      echoProtocolV2(nobleBle, device.id);
      const bleTransport = configureTransport(nobleBle);
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      const notifyCleanup = nobleBle.onNotification.mock.results[0].value;
      await bleTransport.release(device.id, mode === 'onclose', mode !== 'ordinary release');

      const input = {
        uuid: device.id,
        expectedProtocol: 'V2' as const,
        forceProtocolDetection: mode === 'forced probe',
      };
      await bleTransport.acquire(input);

      expect(notifyCleanup).toHaveBeenCalledTimes(1);
      expect(nobleBle.connect).toHaveBeenCalledTimes(2);
      expect(nobleBle.subscribe).toHaveBeenCalledTimes(2);
      await bleTransport.disconnect(device.id);
    }
  );

  test('rebuilds a retained link when renewing it waits on an idle teardown', async () => {
    const device = { id: 'retained-idle-race-id', name: 'Pro 2' };
    const release = jest.fn().mockResolvedValue(undefined);
    const nobleBle = { ...createNobleBle(device), release };
    echoProtocolV2(nobleBle, device.id);
    const bleTransport = configureTransport(nobleBle);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    await bleTransport.release(device.id, false, false, { retainLink: true });
    const disconnectHandler = nobleBle.onDeviceDisconnected.mock.calls[0][0];
    const notifyCleanup = nobleBle.onNotification.mock.results[0].value;
    // Main broadcasts the idle teardown before CONNECT returns on a fresh link.
    nobleBle.connect.mockImplementationOnce(() => {
      disconnectHandler({ ...device, reason: EBleDisconnectReason.IdleKeepAlive });
      return Promise.resolve();
    });

    await expect(
      bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).resolves.toMatchObject({ uuid: device.id, protocolType: 'V2' });
    await expect(bleTransport.call(device.id, 'Ping', {})).resolves.toMatchObject({
      type: 'Success',
    });

    expect(notifyCleanup).toHaveBeenCalledTimes(1);
    expect(nobleBle.connect).toHaveBeenCalledTimes(3);
    expect(nobleBle.subscribe).toHaveBeenCalledTimes(2);
    await bleTransport.disconnect(device.id);
  });

  test.each([false, true])(
    'rebuilds a retained link after a disconnect, including during lookup: %s',
    async duringLookup => {
      const device = { id: 'retained-drop-id', name: 'Pro 2' };
      const nobleBle = createNobleBle(device);
      echoProtocolV2(nobleBle, device.id);
      const bleTransport = configureTransport(nobleBle);
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await bleTransport.release(device.id, false, true);
      const disconnectHandler = nobleBle.onDeviceDisconnected.mock.calls[0][0];
      const notifyCleanup = nobleBle.onNotification.mock.results[0].value;
      const drop = () =>
        disconnectHandler({ ...device, reason: EBleDisconnectReason.DeviceDisconnected });
      if (duringLookup) {
        nobleBle.getDevice.mockImplementationOnce(() => {
          drop();
          return Promise.resolve(device);
        });
      } else {
        drop();
      }

      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await expect(bleTransport.call(device.id, 'Ping', {})).resolves.toMatchObject({
        type: 'Success',
      });

      expect(notifyCleanup).toHaveBeenCalledTimes(1);
      expect(nobleBle.connect).toHaveBeenCalledTimes(2);
      expect(nobleBle.subscribe).toHaveBeenCalledTimes(2);
      await bleTransport.disconnect(device.id);
    }
  );

  test('disconnects a reused link on timeout without replaying the call', async () => {
    const device = { id: 'retained-timeout-id', name: 'Pro 2' };
    const nobleBle = createNobleBle(device);
    echoProtocolV2(nobleBle, device.id);
    const bleTransport = configureTransport(nobleBle);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    await bleTransport.release(device.id, false, true);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    nobleBle.write.mockImplementationOnce(() => Promise.resolve());

    await expect(bleTransport.call(device.id, 'Ping', {}, { timeoutMs: 10 })).rejects.toMatchObject(
      {
        errorCode: HardwareErrorCode.BleTimeoutError,
      }
    );

    expect(nobleBle.write).toHaveBeenCalledTimes(2);
    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    expect(nobleBle.subscribe).toHaveBeenCalledTimes(2);
    await bleTransport.disconnect(device.id);
  });

  test('invalidates a retained link when native release fails', async () => {
    const device = { id: 'retained-release-failure-id', name: 'Pro 2' };
    const release = jest.fn().mockRejectedValueOnce(new Error('IPC release failed'));
    const nobleBle = { ...createNobleBle(device), release };
    echoProtocolV2(nobleBle, device.id);
    const bleTransport = configureTransport(nobleBle);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    const notifyCleanup = nobleBle.onNotification.mock.results[0].value;

    await bleTransport.release(device.id, false, true);

    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
    expect(notifyCleanup).toHaveBeenCalledTimes(1);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    expect(nobleBle.subscribe).toHaveBeenCalledTimes(2);
    await bleTransport.disconnect(device.id);
  });

  test('still cancels an in-flight V2 write when release requests retention', async () => {
    const device = { id: 'active-release-id', name: 'Pro 2' };
    const nobleBle = createNobleBle(device);
    echoProtocolV2(nobleBle, device.id);
    const bleTransport = configureTransport(nobleBle);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    const started = createDeferred<void>();
    const write = createDeferred<void>();
    nobleBle.write.mockImplementationOnce(() => {
      started.resolve();
      return write.promise;
    });
    const result = bleTransport.call(device.id, 'Ping', {}).catch(error => error);
    await started.promise;

    try {
      const releasing = bleTransport.release(device.id, false, true);
      write.resolve();
      await releasing;
      await expect(result).resolves.toMatchObject({ message: 'Electron BLE transport released' });
      expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
    } finally {
      write.resolve();
      await bleTransport.disconnect(device.id);
    }
  });

  test('forceNative disconnects a device the renderer no longer tracks', async () => {
    const device = { id: 'presumed-dead-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle) as any;

    await bleTransport.releaseNative(device.id, { forceNative: true });

    expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('keeps raw BLE lifecycle payloads off the public device event channel', async () => {
    const device = { id: 'lifecycle-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const emitter = new EventEmitter();
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    let disconnectHandler: ((device: { id: string; name: string | null }) => void) | undefined;
    let responseSeq = 0;

    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.onDeviceDisconnected.mockImplementation(handler => {
      disconnectHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      responseSeq += 1;
      const response = ProtocolV2.encodeFrame(
        schemas,
        'Success',
        { message: 'ok' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
      );
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(response)), 0);
      return Promise.resolve();
    });

    const publicConnect = jest.fn();
    const publicDisconnect = jest.fn();
    const transportDisconnect = jest.fn();
    emitter.on('device-connect', publicConnect);
    emitter.on('device-disconnect', publicDisconnect);
    emitter.on('transport-device-disconnect', transportDisconnect);
    const bleTransport = configureTransport(nobleBle, emitter);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    expect(nobleBle.subscribe.mock.invocationCallOrder[0]).toBeLessThan(
      nobleBle.getDevice.mock.invocationCallOrder[1]
    );
    disconnectHandler?.(device);

    expect(publicConnect).not.toHaveBeenCalled();
    expect(publicDisconnect).not.toHaveBeenCalled();
    expect(transportDisconnect).toHaveBeenCalledWith({
      id: device.id,
      connectId: device.id,
      name: device.name,
    });
  });

  test('uses the Protocol V2 BLE writer with the Electron packet size', async () => {
    const device = { id: 'chunked-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle) as any;
    const context = {
      messageName: 'Ping',
      timeoutMs: 1000,
      highThroughput: false,
      generation: 1,
      signal: new AbortController().signal,
    };

    await bleTransport.writeProtocolV2Frame(device.id, new Uint8Array(193), context, jest.fn());

    expect(nobleBle.write).toHaveBeenCalledTimes(2);
    expect(nobleBle.write.mock.calls.map(([, hex]) => hex.length / 2)).toEqual([192, 1]);
    expect(nobleBle.write.mock.calls.every(([, , options]) => options?.pacingDelayMs === 0)).toBe(
      true
    );
  });

  test('uses the negotiated Noble MTU for Protocol V2 BLE writes', async () => {
    const device = { id: 'mtu-pro2-id', name: 'OneKey Pro 2', mtu: 247 };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle) as any;
    const context = {
      messageName: 'FilesystemFileWrite',
      timeoutMs: 1000,
      highThroughput: true,
      generation: 1,
      signal: new AbortController().signal,
    };

    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      await bleTransport.refreshBlePacketCapacity(device.id);
      await bleTransport.writeProtocolV2Frame(device.id, new Uint8Array(245), context, jest.fn());

      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(nobleBle.write).toHaveBeenCalledTimes(2);
    expect(nobleBle.write.mock.calls.map(([, hex]) => hex.length / 2)).toEqual([244, 1]);
  });

  test('updates Protocol V2 packet capacity when Noble reports a new MTU', async () => {
    const device = { id: 'mtu-event-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let mtuHandler: ((changedDevice: { id: string; mtu: number }) => void) | undefined;
    nobleBle.onMtuChanged.mockImplementation(handler => {
      mtuHandler = handler;
      return jest.fn();
    });
    const bleTransport = configureTransport(nobleBle) as any;
    const context = {
      messageName: 'FilesystemFileWrite',
      timeoutMs: 1000,
      highThroughput: true,
      generation: 1,
      signal: new AbortController().signal,
    };

    bleTransport.createMtuSubscription(device.id);
    mtuHandler?.({ id: device.id, mtu: 247 });
    await bleTransport.writeProtocolV2Frame(device.id, new Uint8Array(245), context, jest.fn());

    expect(nobleBle.write.mock.calls.map(([, hex]) => hex.length / 2)).toEqual([244, 1]);
  });

  test('detects Protocol V2 after Protocol V1 probe timeout', async () => {
    const device = { id: 'unknown-pro2-id', name: 'Unknown BLE Device' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    const probeResponse = ProtocolV2.encodeFrame(
      schemas,
      'Success',
      { message: 'ok' },
      { router: PROTOCOL_V2_CHANNEL_BLE_UART }
    );
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    let writeCount = 0;
    nobleBle.write.mockImplementation(() => {
      writeCount += 1;
      if (writeCount === 2) {
        setTimeout(() => notificationHandler?.(device.id, bytesToHex(probeResponse)), 0);
      }
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);

    try {
      await expect(transport.acquire({ uuid: device.id })).resolves.toEqual(
        expect.objectContaining({
          uuid: device.id,
          protocolType: 'V2',
        })
      );
      expect(transport.getProtocolType(device.id)).toBe('V2');
      expect(nobleBle.connect).toHaveBeenCalledTimes(1);
      expect(nobleBle.subscribe).toHaveBeenCalledTimes(1);
      expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
      expect(nobleBle.disconnect).not.toHaveBeenCalled();
    } finally {
      await transport.release(device.id);
    }
  });

  test('reconnects a declared Protocol V1 device without probing again', async () => {
    const device = { id: 'classic-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;

    // Build a V1 Success notification (no 64-byte padding, matching real BLE behaviour).
    // Format: ?## (3f2323) + typeId BE (0002) + length BE (00000004) + protobuf payload (0a026f6b)
    const v1ResponseHex = '3f23230002000000040a026f6b';

    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      // The first write is the V1 GetFeatures probe; answer with a V1 Success response.
      setTimeout(() => notificationHandler?.(device.id, v1ResponseHex), 0);
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);
    const protocolV2Writer = jest.spyOn(transport as any, 'writeProtocolV2Frame');

    try {
      await expect(transport.acquire({ uuid: device.id })).resolves.toEqual(
        expect.objectContaining({
          uuid: device.id,
        })
      );
      expect(transport.getProtocolType(device.id)).toBe('V1');
      const notifyCleanup = nobleBle.onNotification.mock.results[0].value;
      await transport.release(device.id, false, true);
      expect(transport.getProtocolType(device.id)).toBeUndefined();
      expect(notifyCleanup).toHaveBeenCalledTimes(1);
      await expect(transport.acquire({ uuid: device.id, expectedProtocol: 'V1' })).resolves.toEqual(
        expect.objectContaining({
          uuid: device.id,
        })
      );
      // The first acquire probes because the protocol is unknown; the second
      // declares V1 and must send nothing at all, leaving the first frame on
      // the link to Core — which is what carries the wallet session.
      expect(nobleBle.write).toHaveBeenCalledTimes(1);
      expect(nobleBle.write.mock.calls.every(([, hex]) => /^3f23230037/.test(hex))).toBe(true);
      expect(protocolV2Writer).not.toHaveBeenCalled();
    } finally {
      await transport.release(device.id);
    }
  });

  test('invalidates and disconnects a Protocol V1 link after a response timeout', async () => {
    const device = { id: 'classic-timeout-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    const v1ResponseHex = '3f23230002000000040a026f6b';
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    // A declared V1 acquire writes nothing, so every write here belongs to the
    // call under test and none of them is answered.
    nobleBle.write.mockImplementation(() => Promise.resolve());
    const bleTransport = configureTransport(nobleBle);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V1' });
    await expect(
      bleTransport.call(device.id, 'Initialize', {}, { timeoutMs: 5 })
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.BleTimeoutError });

    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
  });

  test('keeps another device V2 reader when force-cleaning a V1 call', async () => {
    const device = { id: 'classic-force-clean-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    const v1ResponseHex = '3f23230002000000040a026f6b';
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      setTimeout(() => notificationHandler?.(device.id, v1ResponseHex), 0);
      return Promise.resolve();
    });
    const bleTransport = configureTransport(nobleBle) as any;
    const activeV1Call = createDeferred<string>();
    const otherDeviceReader = createDeferred<Uint8Array>();
    activeV1Call.promise.catch(() => undefined);
    otherDeviceReader.promise.catch(() => undefined);
    bleTransport.runPromise = activeV1Call;
    bleTransport.v2FramePromises.set('device-b', otherDeviceReader);

    await bleTransport.acquire({
      uuid: device.id,
      expectedProtocol: 'V1',
      forceCleanRunPromise: true,
    });

    expect(bleTransport.v2FramePromises.get('device-b')).toBe(otherDeviceReader);
    await bleTransport.release(device.id);
  });

  test('rejects a pending V2 reader when its device frame state resets', async () => {
    const nobleBle = createNobleBle();
    const bleTransport = configureTransport(nobleBle) as any;
    const reader = createDeferred<Uint8Array>();
    bleTransport.v2FramePromises.set('device-a', reader);
    const result = Promise.race([
      reader.promise.then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise(resolve => {
        setTimeout(() => resolve('pending'), 20);
      }),
    ]);

    bleTransport.resetProtocolV2Frames('device-a');

    await expect(result).resolves.toBe('rejected');
  });

  test('disconnects when both protocol probes fail and reconnects for the next acquire', async () => {
    const device = { id: 'dead-device-id', name: 'Unknown Device' };
    const nobleBle = createNobleBle(device);

    // Never respond to writes — both probes will timeout
    nobleBle.onNotification.mockImplementation(() => jest.fn());

    const transport = configureTransport(nobleBle);

    await expect(transport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
    });
    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(transport.getProtocolType(device.id)).toBeUndefined();

    echoProtocolV2(nobleBle, device.id);
    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).resolves.toMatchObject({ uuid: device.id });
    expect(nobleBle.connect).toHaveBeenCalledTimes(2);
    expect(nobleBle.disconnect.mock.invocationCallOrder.at(-1)).toBeLessThan(
      nobleBle.connect.mock.invocationCallOrder[1]
    );
    await expect(
      transport.call(device.id, 'Ping', { message: 'after-reconnect' })
    ).resolves.toMatchObject({
      type: 'Success',
      message: { message: 'ok' },
    });
    await transport.release(device.id);
  });

  test('surfaces Protocol V2 link disabled while the initial V1 probe is active', async () => {
    const device = { id: 'usb-priority-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;

    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      const response = ProtocolV2.encodeFrame(
        schemas,
        'Failure',
        { code: 5, message: 'link disabled' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART }
      );
      const splitAt = 4;
      setTimeout(() => {
        notificationHandler?.(device.id, bytesToHex(response.subarray(0, splitAt)));
        notificationHandler?.(device.id, bytesToHex(response.subarray(splitAt)));
      }, 0);
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);

    await expect(transport.acquire({ uuid: device.id })).rejects.toMatchObject({
      name: 'ProtocolV2LinkDisabledError',
      failureCode: 'Failure_ProcessError',
      firmwareMessage: 'link disabled',
    });
    expect(nobleBle.write).toHaveBeenCalledTimes(1);
    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('keeps a first expected Protocol V2 probe miss retryable', async () => {
    const device = { id: 'first-v2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const transport = configureTransport(nobleBle);
    jest.spyOn(transport as any, 'probeProtocolV2').mockResolvedValue(false);

    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
      params: { expectedProtocol: 'V2' },
    });

    expect(nobleBle.connect).toHaveBeenCalledTimes(1);
    expect(transport.getProtocolType(device.id)).toBeUndefined();
  });

  test('keeps a second expected Protocol V2 probe miss retryable', async () => {
    const device = { id: 'retry-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const transport = configureTransport(nobleBle);
    jest.spyOn(transport as any, 'probeProtocolV2').mockResolvedValue(false);

    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
      params: { expectedProtocol: 'V2' },
    });
    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
      params: { expectedProtocol: 'V2' },
    });

    expect(transport.getProtocolType(device.id)).toBeUndefined();
  });

  test('fails Protocol V2 acquire immediately when subscribe reports a connection error', async () => {
    const device = { id: 'subscribe-error-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.subscribe.mockRejectedValue({
      name: 'HardwareError',
      message: 'Bluetooth connection failed',
      errorCode: HardwareErrorCode.BleConnectedError,
    });
    const transport = configureTransport(nobleBle);
    const probe = jest.spyOn(transport as any, 'probeProtocolV2');

    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleConnectedError,
    });

    expect(probe).not.toHaveBeenCalled();
    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('rehydrates a structured connection error before the protocol is known', async () => {
    const device = { id: 'reset-unknown-protocol-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.connect.mockRejectedValue({
      name: 'HardwareError',
      message: 'Bluetooth connection failed',
      errorCode: HardwareErrorCode.BleConnectedError,
    });
    const transport = configureTransport(nobleBle);

    await expect(transport.acquire({ uuid: device.id })).rejects.toMatchObject({
      name: 'HardwareError',
      errorCode: HardwareErrorCode.BleConnectedError,
    });
  });

  test('does not infer hardware errors from native error text in the renderer', async () => {
    const device = { id: 'reset-pro2-localized-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.connect.mockRejectedValue(new Error('CBATTErrorDomain:14 localized native message'));
    const transport = configureTransport(nobleBle);

    try {
      await transport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      throw new Error('Expected acquire to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('CBATTErrorDomain:14 localized native message');
      expect((error as { errorCode?: unknown }).errorCode).toBeUndefined();
    }
  });

  test('preserves a generic macOS connection failure', async () => {
    const device = { id: 'offline-pro2-macos-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.connect.mockRejectedValue(new Error('connection failed'));
    const transport = configureTransport(nobleBle);

    try {
      await transport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      throw new Error('Expected acquire to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('connection failed');
      expect((error as { errorCode?: unknown }).errorCode).toBeUndefined();
    }
  });

  test('preserves a native subscribe failure during Protocol V1 acquire', async () => {
    const device = { id: 'classic-v1-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    nobleBle.subscribe.mockRejectedValue(new Error('Encryption is insufficient'));
    const transport = configureTransport(nobleBle);

    try {
      await transport.acquire({ uuid: device.id, expectedProtocol: 'V1' });
      throw new Error('Expected Protocol V1 acquire to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('Encryption is insufficient');
      expect((error as { errorCode?: unknown }).errorCode).toBeUndefined();
    }
  });

  test('keeps a probe miss retryable after a previously confirmed Protocol V2 connection', async () => {
    const device = { id: 'reset-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const transport = configureTransport(nobleBle);
    const probe = jest.spyOn(transport as any, 'probeProtocolV2').mockResolvedValue(true);

    await transport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    await transport.release(device.id);
    probe.mockResolvedValue(false);

    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
      params: { expectedProtocol: 'V2' },
    });

    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(transport.getProtocolType(device.id)).toBeUndefined();
  });

  test.each([false, true])(
    'preserves an expected Protocol V2 Ping timeout with a prior successful connection: %s',
    async previouslyConnected => {
      const device = { id: 'timeout-pro2-id', name: 'OneKey Pro 2' };
      const nobleBle = createNobleBle(device);
      const transport = configureTransport(nobleBle);

      if (previouslyConnected) {
        echoProtocolV2(nobleBle, device.id);
        await transport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
        await transport.release(device.id);
      }
      // Keep the real probe and response timer, but drop its notification.
      nobleBle.write.mockImplementation(() => Promise.resolve());

      await expect(
        transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
      ).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleTimeoutError,
        message: 'BLE response timeout after 5000ms for Ping',
      });

      expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
      expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
      expect(transport.getProtocolType(device.id)).toBeUndefined();
    }
  );

  test('preserves a native connection error during an expected Protocol V2 probe', async () => {
    const device = { id: 'connection-error-probe-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    nobleBle.write.mockRejectedValue({
      name: 'HardwareError',
      message: 'Bluetooth connection failed',
      errorCode: HardwareErrorCode.BleConnectedError,
    });
    const transport = configureTransport(nobleBle);

    await expect(
      transport.acquire({ uuid: device.id, expectedProtocol: 'V2' })
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.BleConnectedError });

    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
  });

  test('does not take a Protocol V2 hint from the BLE name', async () => {
    const device = { id: 'named-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;

    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    let responseSeq = 0;
    nobleBle.write.mockImplementation(() => {
      responseSeq += 1;
      const response = ProtocolV2.encodeFrame(
        schemas,
        'Success',
        { message: 'ok' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
      );
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(response)), 0);
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);

    try {
      await expect(transport.acquire({ uuid: device.id })).resolves.toEqual(
        expect.objectContaining({
          uuid: device.id,
          protocolType: 'V2',
        })
      );
      expect(nobleBle.write.mock.calls.length).toBeGreaterThan(1);
      expect(transport.getProtocolType(device.id)).toBe('V2');
      await expect(transport.call(device.id, 'Ping', { message: 'after-probe' })).resolves.toEqual({
        type: 'Success',
        message: { message: 'ok' },
      });
      const sentSeqs = nobleBle.write.mock.calls
        .map(([, hex]) => Number.parseInt(hex.slice(12, 14), 16))
        .filter(seq => seq > 0);
      expect(sentSeqs).toEqual([1, 2]);
    } finally {
      await transport.release(device.id);
    }
  });

  test('rejects the active Protocol V2 reader when pairing is rejected', async () => {
    const device = { id: 'pairing-rejected-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    let pairingRejected = false;
    const probeResponse = ProtocolV2.encodeFrame(
      schemas,
      'Success',
      { message: 'ok' },
      { router: PROTOCOL_V2_CHANNEL_BLE_UART }
    );

    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      setTimeout(
        () =>
          notificationHandler?.(
            device.id,
            pairingRejected ? 'PAIRING_REJECTED' : bytesToHex(probeResponse)
          ),
        0
      );
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);

    try {
      await transport.acquire({ uuid: device.id });
      pairingRejected = true;

      await expect(
        transport.call(device.id, 'Ping', { message: 'pairing' }, { timeoutMs: 50 })
      ).rejects.toMatchObject({ errorCode: HardwareErrorCode.BleDeviceBondedCanceled });
    } finally {
      await transport.release(device.id);
    }
  });

  test('rebuilds the active link when Core acquires the same device again', async () => {
    const device = { id: 'repeated-acquire-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    let responseSeq = 0;
    nobleBle.write.mockImplementation(() => {
      responseSeq += 1;
      const sequencedResponse = ProtocolV2.encodeFrame(
        schemas,
        'Success',
        { message: 'ok' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
      );
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(sequencedResponse)), 0);
      return Promise.resolve();
    });
    const transport = configureTransport(nobleBle);

    try {
      await transport.acquire({ uuid: device.id });
      await transport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await expect(
        transport.call(device.id, 'Ping', { message: 'after-reacquire' })
      ).resolves.toEqual({
        type: 'Success',
        message: { message: 'ok' },
      });

      const sentSeqs = nobleBle.write.mock.calls
        .map(([, hex]) => Number.parseInt(hex.slice(12, 14), 16))
        .filter(seq => seq > 0);
      expect(sentSeqs).toEqual([1, 2, 3]);
    } finally {
      await transport.release(device.id);
    }
  });

  test('subscribes to host disconnects once for the transport lifetime', async () => {
    // The previous design registered a listener inside every acquire() and
    // overwrote the cleanup entry without disposing the old one, so each
    // acquire leaked a live handler and a delayed event from a superseded
    // connection could tear down the current one. One transport-lifetime
    // subscription removes that whole class of bug.
    const device = { id: 'single-subscription-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    let responseSeq = 0;
    nobleBle.write.mockImplementation(() => {
      responseSeq += 1;
      const response = ProtocolV2.encodeFrame(
        schemas,
        'Success',
        { message: 'ok' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
      );
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(response)), 0);
      return Promise.resolve();
    });
    const bleTransport = configureTransport(nobleBle);

    try {
      expect(nobleBle.onDeviceDisconnected).toHaveBeenCalledTimes(1);

      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });

      expect(nobleBle.onDeviceDisconnected).toHaveBeenCalledTimes(1);
      expect(bleTransport.getProtocolType(device.id)).toBe('V2');
      await expect(
        bleTransport.call(device.id, 'Ping', { message: 'after-reacquire' })
      ).resolves.toEqual({
        type: 'Success',
        message: { message: 'ok' },
      });
    } finally {
      await bleTransport.release(device.id);
    }
  });

  test('reports a device that drops after a logical release (OK-60486)', async () => {
    // A logical release keeps the native link alive for the keep-alive window.
    // A drop during that window must still reach consumers, or the UI keeps
    // showing the device as connected forever.
    const device = { id: 'idle-drop-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const emitter = new EventEmitter();
    let disconnectHandler:
      | ((d: { id: string; name: string; reason?: EBleDisconnectReason }) => void)
      | undefined;
    nobleBle.onDeviceDisconnected.mockImplementation(handler => {
      disconnectHandler = handler;
      return jest.fn();
    });
    echoProtocolV2(nobleBle, device.id);
    const transportDisconnect = jest.fn();
    emitter.on('transport-device-disconnect', transportDisconnect);
    const bleTransport = configureTransport(nobleBle, emitter);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    await bleTransport.release(device.id);

    disconnectHandler?.({ ...device, reason: EBleDisconnectReason.DeviceDisconnected });

    expect(transportDisconnect).toHaveBeenCalledWith({
      id: device.id,
      connectId: device.id,
      name: device.name,
    });
  });

  test('reports an idle keep-alive release as a device disconnect', async () => {
    // The main process reclaims idle links on its own timer. That is still a
    // closed link, and consumers track link liveness, so it is reported like
    // any other drop. Nothing reconnects on its own, so the state settles once
    // until the user acts.
    const device = { id: 'keep-alive-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const emitter = new EventEmitter();
    let disconnectHandler:
      | ((d: { id: string; name: string; reason?: EBleDisconnectReason }) => void)
      | undefined;
    nobleBle.onDeviceDisconnected.mockImplementation(handler => {
      disconnectHandler = handler;
      return jest.fn();
    });
    echoProtocolV2(nobleBle, device.id);
    const transportDisconnect = jest.fn();
    emitter.on('transport-device-disconnect', transportDisconnect);
    const bleTransport = configureTransport(nobleBle, emitter);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    disconnectHandler?.({ ...device, reason: EBleDisconnectReason.IdleKeepAlive });

    expect(transportDisconnect).toHaveBeenCalledWith({
      id: device.id,
      connectId: device.id,
      name: device.name,
    });
    // The link really is gone, so cached link state must be dropped too.
    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
  });

  test('treats a disconnect with no reason as a real device drop', async () => {
    // An older host bridge does not send `reason`; defaulting to "device left"
    // preserves the pre-existing behaviour rather than silently ignoring it.
    const device = { id: 'legacy-host-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const emitter = new EventEmitter();
    let disconnectHandler: ((d: { id: string; name: string }) => void) | undefined;
    nobleBle.onDeviceDisconnected.mockImplementation(handler => {
      disconnectHandler = handler;
      return jest.fn();
    });
    echoProtocolV2(nobleBle, device.id);
    const transportDisconnect = jest.fn();
    emitter.on('transport-device-disconnect', transportDisconnect);
    const bleTransport = configureTransport(nobleBle, emitter);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    disconnectHandler?.(device);

    expect(transportDisconnect).toHaveBeenCalledWith({
      id: device.id,
      connectId: device.id,
      name: device.name,
    });
  });

  test('preserves the active Protocol V2 link when the same schema is configured again', async () => {
    const device = { id: 'stable-schema-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    let responseSeq = 0;
    nobleBle.write.mockImplementation(() => {
      responseSeq += 1;
      const response = ProtocolV2.encodeFrame(
        schemas,
        'Success',
        { message: 'ok' },
        { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: responseSeq }
      );
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(response)), 0);
      return Promise.resolve();
    });
    const bleTransport = configureTransport(nobleBle);

    try {
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      const invalidateAllLinks = jest.spyOn(
        (bleTransport as any).protocolV2Links,
        'invalidateAllLinks'
      );
      bleTransport.configureProtocolV2(protocolV2Schema);
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
      expect(invalidateAllLinks).not.toHaveBeenCalled();
      await expect(
        bleTransport.call(device.id, 'Ping', { message: 'same-schema' })
      ).resolves.toEqual({
        type: 'Success',
        message: { message: 'ok' },
      });
      const sentSeqs = nobleBle.write.mock.calls.map(([, hex]) =>
        Number.parseInt(hex.slice(12, 14), 16)
      );
      expect(sentSeqs).toEqual([1, 2]);
    } finally {
      await bleTransport.release(device.id);
    }
  });

  test('rejects oversized Protocol V2 requests before writing to Electron BLE', async () => {
    const device = { id: 'oversized-frame-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let notificationHandler: ((deviceId: string, data: string) => void) | undefined;
    const probeResponse = ProtocolV2.encodeFrame(
      schemas,
      'Success',
      { message: 'ok' },
      { router: PROTOCOL_V2_CHANNEL_BLE_UART }
    );
    nobleBle.onNotification.mockImplementation(handler => {
      notificationHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementation(() => {
      setTimeout(() => notificationHandler?.(device.id, bytesToHex(probeResponse)), 0);
      return Promise.resolve();
    });
    const bleTransport = configureTransport(nobleBle);

    try {
      await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
      expect(nobleBle.write).toHaveBeenCalledTimes(1);

      await expect(
        bleTransport.call(device.id, 'Ping', { message: 'x'.repeat(2048) })
      ).rejects.toThrow(/Protocol V2 frame too large for transport/);
      expect(nobleBle.write).toHaveBeenCalledTimes(1);
    } finally {
      await bleTransport.release(device.id);
    }
  });

  test('stop() unsubscribes host disconnect listener and releases owned links idempotently', async () => {
    const device = { id: 'stop-cleanup-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    const emitter = new EventEmitter();
    const hostDisconnectCleanup = jest.fn();
    const notifyCleanup = jest.fn();
    const mtuCleanup = jest.fn();
    let disconnectHandler:
      | ((d: { id: string; name: string; reason?: EBleDisconnectReason }) => void)
      | undefined;

    nobleBle.onDeviceDisconnected.mockImplementation(handler => {
      disconnectHandler = handler;
      return () => {
        hostDisconnectCleanup();
        disconnectHandler = undefined;
      };
    });
    echoProtocolV2(nobleBle, device.id);
    const echoOnNotification = nobleBle.onNotification.getMockImplementation();
    nobleBle.onNotification.mockImplementation(handler => {
      echoOnNotification?.(handler);
      return notifyCleanup;
    });
    nobleBle.onMtuChanged.mockImplementation(() => mtuCleanup);

    const transportDisconnect = jest.fn();
    emitter.on('transport-device-disconnect', transportDisconnect);
    const bleTransport = configureTransport(nobleBle, emitter);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    expect(bleTransport.getProtocolType(device.id)).toBe('V2');

    await bleTransport.stop();

    expect(hostDisconnectCleanup).toHaveBeenCalledTimes(1);
    expect(notifyCleanup).toHaveBeenCalledTimes(1);
    expect(mtuCleanup).toHaveBeenCalledTimes(1);
    expect(nobleBle.unsubscribe).toHaveBeenCalledWith(device.id);
    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();

    // Calling stop() again is a safe no-op.
    await bleTransport.stop();
    expect(hostDisconnectCleanup).toHaveBeenCalledTimes(1);
    expect(nobleBle.disconnect).toHaveBeenCalledTimes(1);

    // Late host disconnect events are no longer delivered to the stopped transport.
    disconnectHandler?.({ ...device, reason: EBleDisconnectReason.DeviceDisconnected });
    expect(transportDisconnect).not.toHaveBeenCalled();
  });

  test('stop() during getDevice() does not let retired acquire disconnect a replacement link', async () => {
    const device = { id: 'lookup-stop-pro2-id', name: 'OneKey Pro 2' };
    const nobleBle = createNobleBle(device);
    let resolveGetDevice: ((value: typeof device) => void) | undefined;
    nobleBle.getDevice.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveGetDevice = resolve;
        })
    );
    const bleTransport = configureTransport(nobleBle);

    const acquiring = bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V2' });
    const stopping = bleTransport.stop();
    await stopping;
    // Clear disconnect count recorded during stopResources() so we verify the late
    // retired acquire does not issue another disconnect against a replacement link.
    nobleBle.disconnect.mockClear();

    resolveGetDevice?.(device);
    await expect(acquiring).rejects.toThrow(/Electron BLE transport is stopped/);
    expect(nobleBle.connect).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).not.toHaveBeenCalled();
  });

  test('wakes a sleeping legacy V1 Classic with Initialize after silent GetFeatures without probing V2', async () => {
    const device = { id: 'sleeping-classic-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    const probeProtocolV1 = jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    const probeProtocolV2 = jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1').mockResolvedValue({
      type: 'Features',
      message: {},
    });

    await expect(bleTransport.acquire({ uuid: device.id })).resolves.toMatchObject({
      uuid: device.id,
      protocolType: 'V1',
    });

    expect(probeProtocolV1).toHaveBeenCalledTimes(1);
    expect(callProtocolV1).toHaveBeenCalledTimes(1);
    expect(callProtocolV1.mock.calls[0]?.[1]).toBe('Initialize');
    expect(probeProtocolV2).not.toHaveBeenCalled();
  });

  test('skips Initialize wake on Electron BLE when onlyConnectBleDevice is true', async () => {
    const device = { id: 'only-connect-classic-id', name: 'K1361' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1').mockResolvedValue({
      type: 'Features',
      message: {},
    });

    await expect(
      bleTransport.acquire({ uuid: device.id, onlyConnectBleDevice: true })
    ).rejects.toBeDefined();
    expect(callProtocolV1).not.toHaveBeenCalled();
  });

  test('propagates Windows pairing rejection from GetFeatures without consuming the wake for later reconnects', async () => {
    const device = { id: 'win-pairing-classic-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    const probeProtocolV2 = jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);

    // Attempt 1: host aborts GetFeatures write after Windows pairing rejection.
    nobleBle.write.mockRejectedValueOnce(
      ERRORS.TypedError(
        HardwareErrorCode.BleConnectedError,
        'Write failed with abortable error for device win-pairing-classic-id: status: 3'
      )
    );
    await expect(bleTransport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleConnectedError,
    });
    expect(nobleBle.write).toHaveBeenCalledTimes(1);
    expect(probeProtocolV2).not.toHaveBeenCalled();

    // Attempt 2: paired successfully, GetFeatures still silent (device asleep), so the
    // preserved wake sends a one-shot Initialize and confirms V1.
    nobleBle.write.mockClear();
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValueOnce(false);
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1').mockResolvedValueOnce({
      type: 'Features',
      message: {},
    });

    await expect(bleTransport.acquire({ uuid: device.id })).resolves.toMatchObject({
      uuid: device.id,
      protocolType: 'V1',
    });
    expect(callProtocolV1).toHaveBeenCalledWith(
      device.id,
      'Initialize',
      {},
      { timeoutMs: 3000 },
      { oneShot: true },
      true
    );
  });

  test('sends Initialize wake as a single one-shot native write and preserves wake when host proves write never started', async () => {
    const device = { id: 'oneshot-classic-id', name: 'K1361' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);

    // Attempt 1: host rejects Initialize before submitting a GATT write.
    nobleBle.write.mockRejectedValueOnce(
      ERRORS.TypedError(
        HardwareErrorCode.BleCharacteristicNotFound,
        'Device oneshot-classic-id not connected or characteristics not available'
      )
    );
    await expect(bleTransport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleCharacteristicNotFound,
    });
    expect(nobleBle.write).toHaveBeenCalledTimes(1);
    expect(nobleBle.write.mock.calls[0]?.[2]).toEqual({ oneShot: true });

    // Attempt 2: wake is still armed and executes one native write with { oneShot: true }.
    nobleBle.write.mockClear();
    let notifyHandler: ((id: string, hex: string) => void) | undefined;
    nobleBle.onNotification.mockImplementation(handler => {
      notifyHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementationOnce((id: string) => {
      const reply = ProtocolV1.encodeTransportPackets(schemas.protocolV1, 'Success', {
        message: 'ok',
      });
      const packetHex = reply[0].toString('hex');
      const payloadLen = parseInt(packetHex.slice(10, 18), 16);
      notifyHandler?.(id, packetHex.slice(0, (9 + payloadLen) * 2));
      return Promise.resolve();
    });

    await expect(bleTransport.acquire({ uuid: device.id })).resolves.toMatchObject({
      uuid: device.id,
      protocolType: 'V1',
    });
    expect(nobleBle.write).toHaveBeenCalledTimes(1);
    expect(nobleBle.write.mock.calls[0]?.[2]).toEqual({ oneShot: true });
  });

  test('sends initial V1 GetFeatures probe with oneShot and rethrows TransportCallInProgress without waking', async () => {
    const device = { id: 'oneshot-getfeatures-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    let notifyHandler: ((id: string, hex: string) => void) | undefined;
    nobleBle.onNotification.mockImplementation(handler => {
      notifyHandler = handler;
      return jest.fn();
    });
    nobleBle.write.mockImplementationOnce((id: string) => {
      const reply = ProtocolV1.encodeTransportPackets(schemas.protocolV1, 'Success', {
        message: 'ok',
      });
      const packetHex = reply[0].toString('hex');
      const payloadLen = parseInt(packetHex.slice(10, 18), 16);
      notifyHandler?.(id, packetHex.slice(0, (9 + payloadLen) * 2));
      return Promise.resolve();
    });
    const bleTransport = configureTransport(nobleBle);

    await expect(bleTransport.acquire({ uuid: device.id })).resolves.toMatchObject({
      uuid: device.id,
      protocolType: 'V1',
    });
    expect(nobleBle.write).toHaveBeenCalledTimes(1);
    expect(nobleBle.write.mock.calls[0]?.[2]).toEqual({ oneShot: true });

    await bleTransport.release(device.id);

    const probes = bleTransport as any;
    const inProgressErr = ERRORS.TypedError(HardwareErrorCode.TransportCallInProgress);
    const callSpy = jest.spyOn(probes, 'callProtocolV1').mockRejectedValueOnce(inProgressErr);
    const wakeSpy = jest.spyOn(probes, 'wakeSilentProtocolV1Device');

    await expect(bleTransport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportCallInProgress,
    });
    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  test('skips Electron Initialize wake if abortSignal aborts during probe state reset', async () => {
    const device = { id: 'abort-reset-classic-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    const abortController = new AbortController();
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    jest.spyOn(probes, 'resetProbeStateAfterProtocolProbe').mockImplementation(() => {
      abortController.abort();
      return Promise.resolve();
    });
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1');

    await expect(
      bleTransport.acquire({ uuid: device.id, abortSignal: abortController.signal })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(callProtocolV1).not.toHaveBeenCalled();
  });

  test('does not send Initialize wake when GetFeatures fails from an ordinary GATT write error', async () => {
    const device = { id: 'gatt-write-err-classic-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    const wakeSpy = jest.spyOn(probes, 'wakeSilentProtocolV1Device');
    jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);
    nobleBle.write.mockRejectedValueOnce(new Error('GATT write error'));

    await expect(bleTransport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.TransportProtocolProbeFailed,
    });
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  test('prevents a canceled acquire whose getDevice settles late from disconnecting a replacement acquire', async () => {
    const device = { id: 'superseded-acquire-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    let resolveFirstGetDevice: ((d: typeof device) => void) | undefined;
    nobleBle.getDevice
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstGetDevice = resolve;
          })
      )
      .mockResolvedValue(device);
    const bleTransport = configureTransport(nobleBle);
    const abortA = new AbortController();

    const acquireA = bleTransport.acquire({
      uuid: device.id,
      expectedProtocol: 'V1',
      abortSignal: abortA.signal,
    });
    abortA.abort();

    // Acquire B succeeds while acquire A is still waiting on getDevice.
    await expect(
      bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V1' })
    ).resolves.toMatchObject({ uuid: device.id, protocolType: 'V1' });
    nobleBle.disconnect.mockClear();
    nobleBle.unsubscribe.mockClear();

    // Acquire A resumes when its delayed lookup settles; it must not tear down B's link.
    resolveFirstGetDevice?.(device);
    await expect(acquireA).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(nobleBle.unsubscribe).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).not.toHaveBeenCalled();
    expect(bleTransport.getProtocolType(device.id)).toBe('V1');
  });

  test('restores wake eligibility when Windows rejects the Initialize wake write with writeRejected', async () => {
    const device = { id: 'win-wake-reject-id', name: 'K8141' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);

    nobleBle.write.mockRejectedValueOnce(
      ERRORS.TypedError(
        HardwareErrorCode.BleConnectedError,
        'Write failed with abortable error for device win-wake-reject-id: status: 3',
        { writeRejected: true }
      )
    );
    await expect(bleTransport.acquire({ uuid: device.id })).rejects.toMatchObject({
      errorCode: HardwareErrorCode.BleConnectedError,
    });

    // After pairing succeeds on the next acquire, Initialize wake must still run.
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1').mockResolvedValueOnce({
      type: 'Features',
      message: {},
    });
    await expect(bleTransport.acquire({ uuid: device.id })).resolves.toMatchObject({
      uuid: device.id,
      protocolType: 'V1',
    });
    expect(callProtocolV1).toHaveBeenCalledTimes(1);
    expect(callProtocolV1.mock.calls[0]?.[1]).toBe('Initialize');
  });

  test('disconnects an ordinary 3000ms Initialize call on timeout instead of treating it as a probe', async () => {
    const device = { id: 'ordinary-init-3s-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    nobleBle.onNotification.mockImplementation(() => jest.fn());
    nobleBle.write.mockImplementation(() => Promise.resolve());
    const bleTransport = configureTransport(nobleBle);

    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V1' });
    jest.useFakeTimers({ doNotFake: ['performance'] });
    try {
      const pending = bleTransport.call(device.id, 'Initialize', {}, { timeoutMs: 3000 });
      const expectation = expect(pending).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleTimeoutError,
      });
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(3000);
      await expectation;
    } finally {
      jest.useRealTimers();
    }

    expect(nobleBle.disconnect).toHaveBeenCalledWith(device.id);
    expect(bleTransport.getProtocolType(device.id)).toBeUndefined();
  });

  test('uses the post-connect device name for Electron legacy V1 wake when initial lookup has a placeholder name', async () => {
    const placeholder = { id: 'cold-classic-id', name: 'OneKey Device' };
    const connected = { id: 'cold-classic-id', name: 'K8141', mtu: 247 };
    const nobleBle = createNobleBle(placeholder);
    nobleBle.getDevice.mockResolvedValueOnce(placeholder).mockResolvedValueOnce(connected);
    const bleTransport = configureTransport(nobleBle);
    const probes = bleTransport as any;
    jest.spyOn(probes, 'probeProtocolV1').mockResolvedValue(false);
    const probeProtocolV2 = jest.spyOn(probes, 'probeProtocolV2').mockResolvedValue(false);
    const callProtocolV1 = jest.spyOn(probes, 'callProtocolV1').mockResolvedValue({
      type: 'Features',
      message: {},
    });

    await expect(bleTransport.acquire({ uuid: placeholder.id })).resolves.toMatchObject({
      uuid: placeholder.id,
      name: 'K8141',
      protocolType: 'V1',
    });
    expect(callProtocolV1).toHaveBeenCalledTimes(1);
    expect(callProtocolV1.mock.calls[0]?.[1]).toBe('Initialize');
    expect(probeProtocolV2).not.toHaveBeenCalled();
  });

  test('rejects an already-aborted acquire without releasing an existing Electron BLE link', async () => {
    const device = { id: 'existing-link-id', name: 'OneKey Classic' };
    const nobleBle = createNobleBle(device);
    const bleTransport = configureTransport(nobleBle);
    await bleTransport.acquire({ uuid: device.id, expectedProtocol: 'V1' });

    const aborted = new AbortController();
    aborted.abort();
    const releaseSpy = jest.spyOn(bleTransport, 'release');
    nobleBle.disconnect.mockClear();

    await expect(
      bleTransport.acquire({
        uuid: device.id,
        expectedProtocol: 'V1',
        abortSignal: aborted.signal,
      })
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(nobleBle.disconnect).not.toHaveBeenCalled();
    expect(bleTransport.getProtocolType(device.id)).toBe('V1');
  });
});
