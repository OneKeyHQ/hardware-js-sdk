import { jest as timerJest } from '@jest/globals';
import {
  DEVICE,
  HardwareErrorCode,
  ORPHAN_ELIGIBLE_ERROR_CODES,
  UI_REQUEST,
  UI_RESPONSE,
  assertTrezorDeviceIdentity,
  createCombinedConnector,
  createHardwareOperationId,
  parseHardwareRuntimeId,
} from '@onekeyfe/hwk-adapter-core';

import { TrezorAdapter, onSdkEvent } from '../index';
import { trezorQueueKey } from '../utils/queueKey';

import type {
  AllNetworkAddressParams,
  DeviceJobQueue,
  IConnector,
} from '@onekeyfe/hwk-adapter-core';

type ConnectMock = jest.Mock<ReturnType<IConnector['connect']>, Parameters<IConnector['connect']>>;
type CallMock = jest.Mock<Promise<unknown>, Parameters<IConnector['call']>>;
type SearchDevicesMock = jest.Mock<
  ReturnType<IConnector['searchDevices']>,
  Parameters<IConnector['searchDevices']>
>;

describe('TrezorAdapter', () => {
  function createConnector(): IConnector {
    return {
      connectionType: 'ble',
      searchDevices: jest.fn().mockResolvedValue([
        {
          connectId: 'safe-7',
          deviceId: 'safe-7',
          name: 'Trezor Safe 7',
          model: 'T3W1',
        },
      ]),
      connect: jest.fn().mockResolvedValue(trezorSession()),
      disconnect: jest.fn().mockResolvedValue(undefined),
      call: jest.fn().mockResolvedValue(Uint8Array.from([4, 5, 6])),
      cancel: jest.fn().mockResolvedValue(undefined),
      uiResponse: jest.fn(),
      on: jest.fn(),
      off: jest.fn(),
      reset: jest.fn(),
    };
  }

  function setup(connector: IConnector = createConnector()) {
    return { connector, adapter: new TrezorAdapter(connector) };
  }

  /** A device Failure as TrezorCore throws it. */
  function trezorFailure(code: string, message: string, extra: Record<string, unknown> = {}) {
    return Object.assign(new Error(message), {
      name: 'TrezorFailureError',
      ...extra,
      response: { type: 'Failure', message: { code, message } },
    });
  }

  function createSeriallessUsbConnector(): IConnector {
    const connector: IConnector = { ...createConnector(), connectionType: 'usb' };
    (connector.searchDevices as SearchDevicesMock).mockResolvedValue([
      {
        connectId: 'trezor-webusb-1209-53c1-0',
        deviceId: '',
        name: 'Trezor USB',
        connectionType: 'usb',
        capabilities: { persistentDeviceIdentity: false },
      },
      {
        connectId: 'trezor-webusb-1209-53c1-1',
        deviceId: '',
        name: 'Trezor USB',
        connectionType: 'usb',
        capabilities: { persistentDeviceIdentity: false },
      },
    ]);
    (connector.connect as ConnectMock).mockImplementation(connectId =>
      Promise.resolve({
        sessionId: `${connectId}-session`,
        deviceInfo: {
          vendor: 'trezor',
          model: 'T2T1',
          firmwareVersion: '2.8.0',
          deviceId:
            connectId === 'trezor-webusb-1209-53c1-1' ? 'expected-device-id' : 'wrong-device-id',
          connectId: connectId ?? '',
          connectionType: 'usb',
          capabilities: { persistentDeviceIdentity: false },
        },
      })
    );
    return connector;
  }

  /** Answers every device-selection request with `sdkConnectId`. */
  function selectDevice(adapter: TrezorAdapter, sdkConnectId = 'safe-7'): jest.Mock {
    const select = jest.fn(event => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, sdkConnectId },
      });
    });
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    return select;
  }

  async function connectOperation(adapter: TrezorAdapter, connectId = 'safe-7'): Promise<string> {
    const connected = await adapter.connectDevice(connectId);
    if (!connected.success) throw new Error(`connectDevice(${connectId}) failed`);
    return connected.payload;
  }

  it('disconnects BLE operations while preserving a USB connection acquired for onboarding', async () => {
    const connector: IConnector = {
      ...createConnector(),
      connectionType: 'usb',
      availableTransports: ['usb', 'ble'],
    };
    const usb = trezorSession('usb-session', { connectId: 'usb-device', connectionType: 'usb' });
    const ble = trezorSession('ble-session');
    (connector.searchDevices as SearchDevicesMock).mockImplementation(async options =>
      [usb, ble]
        .map(session => session.deviceInfo)
        .filter(
          device => !options?.transportType || device.connectionType === options.transportType
        )
    );
    (connector.connect as ConnectMock).mockImplementation(async id =>
      id === 'usb-device' ? usb : ble
    );
    (connector.call as CallMock).mockResolvedValue({
      success: true,
      payload: { device_id: 'safe-7' },
    });
    let bleAllowed = true;
    const adapter = new TrezorAdapter(connector, {
      isTransportAllowed: transport => transport === 'usb' || bleAllowed,
    });
    await adapter.searchDevices();
    const bleOperation = await connectOperation(adapter);
    const usbOperation = await connectOperation(adapter, 'usb-device');
    const usbCall = deferNext<{ success: true; payload: { device_id: string } }>();
    (connector.call as CallMock).mockImplementationOnce(usbCall.next);
    const features = adapter.getFeatures(usbOperation);
    await usbCall.started;

    bleAllowed = false;
    await adapter.disconnectTransport('ble');

    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    expect(connector.disconnect).toHaveBeenCalledWith('ble-session');
    usbCall.resolve({ success: true, payload: { device_id: 'safe-7' } });
    await expect(features).resolves.toMatchObject({ success: true });
    await expect(adapter.getFeatures(bleOperation)).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.OperationEnded },
    });
    await expect(adapter.getFeatures(usbOperation)).resolves.toMatchObject({ success: true });
    await expect(
      adapter.getFeatures('safe-7', {
        expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
        knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
      })
    ).resolves.toMatchObject({ success: true });
    expect(connector.call).toHaveBeenLastCalledWith(
      'usb-session',
      'getFeatures',
      expect.anything()
    );

    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, ({ payload }) => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload:
          payload.transportType === 'ble'
            ? { granted: false, reason: 'bluetoothTurnedOff' }
            : { granted: true },
      });
    });
    await expect(adapter.searchDevices({ transportType: 'ble' })).rejects.toMatchObject({
      params: { permissionDeniedReason: 'bluetoothTurnedOff' },
    });
    await expect(
      adapter.bindBleDevice({
        identity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      })
    ).resolves.toMatchObject({
      success: false,
      payload: { params: { permissionDeniedReason: 'bluetoothTurnedOff' } },
    });
    await adapter.dispose();
  });

  type ConnectorSession = Awaited<ReturnType<IConnector['connect']>>;

  function trezorSession(
    sessionId = 'safe-7-session',
    deviceInfo: Partial<ConnectorSession['deviceInfo']> = {}
  ): ConnectorSession {
    return {
      sessionId,
      deviceInfo: {
        vendor: 'trezor',
        model: 'T3W1',
        firmwareVersion: '',
        deviceId: 'safe-7',
        connectId: 'safe-7',
        connectionType: 'ble',
        ...deviceInfo,
      },
    };
  }

  /** A promise handed out by `next()` that the test settles later; `started` marks the handoff. */
  function deferNext<T>() {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let resolveNext: (value: T) => void = () => undefined;
    let rejectNext: (error: Error) => void = () => undefined;
    return {
      started,
      next: () => {
        markStarted();
        return new Promise<T>((resolve, reject) => {
          resolveNext = resolve;
          rejectNext = reject;
        });
      },
      resolve: (value: T) => resolveNext(value),
      reject: (error: Error) => rejectNext(error),
    };
  }

  /** Queues a v1 app session followed by one business response. */
  function v1Session(connector: IConnector, response: unknown = { address: 'verified-address' }) {
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockResolvedValueOnce(response);
  }

  /** Makes the next connector call hang until the returned function settles it. */
  function holdNextCall(connector: IConnector): (value: unknown) => void {
    let settle: (value: unknown) => void = () => undefined;
    (connector.call as CallMock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          settle = resolve;
        })
    );
    return value => settle(value);
  }

  function jobQueueOf(adapter: TrezorAdapter): DeviceJobQueue {
    return (adapter as unknown as { _jobQueue: DeviceJobQueue })._jobQueue;
  }

  /** Runs `afterJob` each time a queued job settles, in the gap before the next one. */
  function afterEachQueuedJob(adapter: TrezorAdapter, afterJob: () => void): void {
    type EnqueueFn = (
      deviceId: string,
      job: (signal: AbortSignal) => Promise<unknown>,
      options?: unknown
    ) => Promise<unknown>;
    const queue = jobQueueOf(adapter);
    const realEnqueue = queue.enqueue.bind(queue) as EnqueueFn;
    (queue as unknown as { enqueue: EnqueueFn }).enqueue = async (deviceId, job, options) => {
      const result = await realEnqueue(deviceId, job, options);
      afterJob();
      return result;
    };
  }

  /** Answers all-network device calls; returns the method names in send order. */
  function mockBundleCalls(connector: IConnector, onMethod?: (method: string) => void): string[] {
    const methodsSent: string[] = [];
    (connector.call as CallMock).mockImplementation(async (_sessionId, method) => {
      methodsSent.push(method);
      onMethod?.(method);
      if (method === 'getFeatures') return { device_id: 'trezor-device-uuid-abc' };
      if (method === '__thpCreateSession') {
        return { protocol: 'thp', thpSessionId: 'session-empty' };
      }
      return { address: `0x${methodsSent.length}`, path: "m/44'/60'/0'/0/0" };
    });
    return methodsSent;
  }

  const EVM_PATH = "m/44'/60'/0'/0/0";
  const EVM_PARAMS = { path: EVM_PATH, useEmptyPassphrase: true };
  const EVM_SILENT_PARAMS = { ...EVM_PARAMS, showOnDevice: false };
  const ETH_ITEM: AllNetworkAddressParams = {
    network: 'eth',
    methodName: 'evmGetAddress',
    path: EVM_PATH,
    showOnDevice: false,
  };

  const THREE_CHAIN_BUNDLE: AllNetworkAddressParams[] = [
    ETH_ITEM,
    { network: 'sol', methodName: 'solGetAddress', path: "m/44'/501'/0'/0'", showOnDevice: false },
    {
      network: 'tron',
      methodName: 'tronGetAddress',
      path: "m/44'/195'/0'/0/0",
      showOnDevice: false,
    },
  ];

  it('searches and connects through injected connector', async () => {
    const { adapter } = setup();

    await expect(adapter.searchDevices()).resolves.toHaveLength(1);
    await expect(adapter.connectDevice('safe-7')).resolves.toEqual({
      success: true,
      payload: expect.any(String),
    });
  });

  it.each([
    ['usb', undefined],
    ['usb', 'safe-7'],
    ['ble', undefined],
    ['ble', 'safe-7'],
  ] as const)(
    'rejects a late explicit connection after cancellation (%s, %s)',
    async (transport, target) => {
      const { connector, adapter } = setup({ ...createConnector(), connectionType: transport });
      const connect = deferNext<ConnectorSession>();
      (connector.connect as ConnectMock).mockImplementationOnce(connect.next);
      let settled = false;
      const pending = adapter.connectDevice('safe-7').finally(() => {
        settled = true;
      });
      await connect.started;
      adapter.cancel(target);
      await new Promise(resolve => setImmediate(resolve));
      await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceBusyInternal },
      });
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      expect(connector.disconnect).not.toHaveBeenCalled();
      connect.resolve(trezorSession('late-session', { connectionType: transport }));
      const result = await pending;
      await new Promise(resolve => setImmediate(resolve));
      try {
        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.UserAborted },
        });
        expect(connector.disconnect).toHaveBeenCalledWith('late-session');
        expect(connector.call).not.toHaveBeenCalled();
        const retry = await adapter.connectDevice('safe-7');
        expect(retry.success).toBe(true);
        if (retry.success) await adapter.releaseOperation(retry.payload);
      } finally {
        await adapter.dispose();
      }
    }
  );

  it.each([undefined, 'safe-7'])(
    'does not connect after cancelled permission is granted late (%s)',
    async target => {
      const { connector, adapter } = setup();
      let permissionRequested!: () => void;
      const requested = new Promise<void>(resolve => {
        permissionRequested = resolve;
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, permissionRequested);
      const pending = adapter.connectDevice('safe-7');
      await requested;
      adapter.cancel(target);
      try {
        await expect(pending).resolves.toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.UserAborted },
        });
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(connector.connect).not.toHaveBeenCalled();
      } finally {
        await adapter.dispose();
      }
    }
  );

  /** Hosts must acknowledge every binding; return the payloads the SDK asked to save. */
  function acknowledgeBindings(adapter: TrezorAdapter, saved = true): jest.Mock {
    const save = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SAVE_DEVICE_BINDING, event => {
      save(event.payload);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SAVE_DEVICE_BINDING,
        payload: { requestId: event.payload.requestId, saved },
      });
    });
    return save;
  }

  it.each([true, false])(
    'explicit BLE binding verifies and saves without a wallet call (saved=%s)',
    async saved => {
      const connector = createConnector();
      const adapter = new TrezorAdapter(connector, {
        knownDeviceConnections: [{ deviceId: 'safe-7', bleConnectId: 'old-ble' }],
      });
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        expect(event.payload.context).toMatchObject({ reason: 'manual-rebind' });
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { requestId: event.payload.requestId, sdkConnectId: 'safe-7' },
        });
      });
      const save = acknowledgeBindings(adapter, saved);
      const result = await adapter.bindBleDevice({
        identity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
        extra: { dbDeviceId: 'db-trezor' },
      });
      expect(result.success).toBe(saved);
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
          extra: { dbDeviceId: 'db-trezor' },
        })
      );
      expect(connector.call).not.toHaveBeenCalled();
      expect(connector.connect).not.toHaveBeenCalledWith('old-ble', expect.anything());
      expect(connector.disconnect).toHaveBeenCalledTimes(saved ? 0 : 1);
      await adapter.dispose();
    }
  );

  it('does not forget a known BLE binding when call metadata supplies an empty list', async () => {
    const connector = createConnector();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('Not advertising'), { code: HardwareErrorCode.DeviceNotFound })
    );
    const adapter = new TrezorAdapter(connector, {
      knownDeviceConnections: [{ deviceId: 'safe-7', bleConnectId: 'old-ble' }],
    });
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(connector.connect).toHaveBeenCalledWith('old-ble', { transportType: 'ble' });
    expect(select).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('does not save a different physical device during manual BLE binding', async () => {
    const { connector, adapter } = setup();
    const save = acknowledgeBindings(adapter);
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: event.payload.rejectedConnectId
          ? { requestId: event.payload.requestId, cancelled: true }
          : { requestId: event.payload.requestId, sdkConnectId: 'safe-7' },
      });
    });
    const result = await adapter.bindBleDevice({
      identity: { vendor: 'trezor', type: 'deviceId', value: 'original-device' },
    });
    expect(result.success).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('closes the binding request when the call exits before any device work', async () => {
    const { adapter } = setup();
    const status = jest.fn();
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
    selectDevice(adapter);
    // No passphraseState and no useEmptyPassphrase: the call returns InvalidParams
    // before it reaches the device, well after the user picked a BLE endpoint.
    const result = await adapter.evmGetAddress('', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      knownConnections: [],
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.InvalidParams },
    });
    expect(status.mock.calls.map(([event]) => event.payload.status)).toEqual([
      'verifying',
      'failed',
    ]);
    await adapter.dispose();
  });

  it('keeps saved binding terminal when the following business call fails', async () => {
    const { connector, adapter } = setup();
    const save = acknowledgeBindings(adapter);
    const status = jest.fn();
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
    selectDevice(adapter);
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockRejectedValueOnce(
        Object.assign(new Error('Disconnected'), { code: HardwareErrorCode.DeviceDisconnected })
      );
    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });
    expect(result.success).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(status.mock.calls.map(([event]) => event.payload.status)).toEqual([
      'verifying',
      'saved',
    ]);
    await adapter.dispose();
  });

  it('reconnects a known BLE endpoint and verifies identity before the wallet call', async () => {
    const connector = createConnector();
    (connector.searchDevices as SearchDevicesMock).mockResolvedValue([]);
    v1Session(connector);
    const adapter = new TrezorAdapter(connector, {
      knownDeviceConnections: [{ deviceId: 'safe-7', bleConnectId: 'safe-7' }],
    });
    const select = jest.fn();
    const save = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    adapter.on(UI_REQUEST.REQUEST_SAVE_DEVICE_BINDING, save);

    const result = await adapter.evmGetAddress('', 'safe-7', EVM_PARAMS);

    expect(result.success).toBe(true);
    expect(connector.connect).toHaveBeenCalledWith('safe-7', { transportType: 'ble' });
    expect(select).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'returns to USB during automatic BLE discovery (wrong USB first=%s)',
    async wrongUsbFirst => {
      const connector: IConnector = { ...createConnector(), availableTransports: ['usb', 'ble'] };
      const adapter = new TrezorAdapter(connector);
      let usbPresent = false;
      (connector.searchDevices as SearchDevicesMock).mockImplementation(async options =>
        options?.transportType === 'usb'
          ? usbPresent
            ? [
                ...(wrongUsbFirst
                  ? [{ connectId: 'usb-other', connectionType: 'usb' as const, name: 'Other USB' }]
                  : []),
                { connectId: 'usb-returned', connectionType: 'usb', name: 'Trezor USB' },
              ]
            : []
          : [{ connectId: 'safe-7', connectionType: 'ble', name: 'Trezor BLE' }]
      );
      (connector.connect as ConnectMock).mockImplementation(async connectId =>
        trezorSession(`${connectId}-session`, {
          deviceId: connectId === 'usb-other' ? 'different-device' : 'safe-7',
          connectId: connectId ?? '',
          connectionType: 'usb',
        })
      );
      (connector.call as CallMock).mockImplementation(async (_session, method) =>
        method === 'createAppSession' ? { protocol: 'v1' } : { address: 'verified-address' }
      );
      const save = acknowledgeBindings(adapter);
      const status = jest.fn();
      adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, () => {
        usbPresent = true;
      });
      let settled = false;
      const pending = adapter
        .evmGetAddress('usb-returned', 'safe-7', {
          path: "m/44'/60'/0'/0/0",
          useEmptyPassphrase: true,
          knownConnections: wrongUsbFirst ? [] : [{ transport: 'usb', connectId: 'usb-returned' }],
        })
        .finally(() => {
          settled = true;
        });
      for (let i = 0; i < 20 && !settled; i += 1) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (!settled) adapter.cancel();
      expect((await pending).success).toBe(true);
      expect(connector.connect).toHaveBeenCalledWith('usb-returned', { transportType: 'usb' });
      expect(connector.connect).toHaveBeenCalledTimes(wrongUsbFirst ? 2 : 1);
      if (wrongUsbFirst) {
        expect(connector.disconnect).toHaveBeenCalledWith('usb-other-session');
        expect(
          (connector.call as CallMock).mock.calls.some(
            ([session]) => session === 'usb-other-session'
          )
        ).toBe(false);
      }
      expect(save).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith({
        type: UI_REQUEST.DEVICE_BINDING_STATUS,
        payload: { selectionRequestId: expect.any(String), status: 'cancelled' },
      });
      expect(connector.call).toHaveBeenCalledWith(
        'usb-returned-session',
        'evmGetAddress',
        expect.anything()
      );
    }
  );

  it('keeps a manual BLE rebind in BLE discovery even when USB is available', async () => {
    const connector: IConnector = { ...createConnector(), availableTransports: ['usb', 'ble'] };
    const adapter = new TrezorAdapter(connector);
    (connector.searchDevices as SearchDevicesMock).mockImplementation(async options => [
      {
        connectId: options?.transportType === 'usb' ? 'usb-other' : 'safe-7',
        connectionType: options?.transportType === 'usb' ? 'usb' : 'ble',
        name: 'Trezor',
      },
    ]);
    let snapshots = 0;
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      snapshots += 1;
      if (snapshots < 2) return;
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, sdkConnectId: 'safe-7' },
      });
    });
    const save = acknowledgeBindings(adapter);
    const result = await adapter.bindBleDevice({
      identity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
    });
    expect(result.success).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(
      (connector.searchDevices as SearchDevicesMock).mock.calls.every(
        ([options]) => options?.transportType === 'ble'
      )
    ).toBe(true);
    expect(connector.connect).toHaveBeenCalledWith('safe-7', { transportType: 'ble' });
  });

  it('asks the host to select even a sole unbound BLE device', async () => {
    const { connector, adapter } = setup();
    v1Session(connector);
    const selected = jest.fn(event => {
      expect(connector.connect).not.toHaveBeenCalled();
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: {
          sdkConnectId: event.payload.devices[0].connectId,
          requestId: event.payload.requestId,
        },
      });
    });
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, selected);
    const save = acknowledgeBindings(adapter);

    const result = await adapter.evmGetAddress('', 'safe-7', EVM_PARAMS);

    expect(result.success).toBe(true);
    expect(selected).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledWith('safe-7', { transportType: 'ble' });
  });

  it.each([true, false])(
    'runs the wallet call after the binding answer (saved=%s)',
    async saved => {
      const { connector, adapter } = setup();
      (connector.call as CallMock).mockImplementation(async (_session, method) => {
        if (method === 'createAppSession') return { protocol: 'v1' };
        return { address: 'verified-address' };
      });
      selectDevice(adapter);
      const save = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_SAVE_DEVICE_BINDING, event => {
        save(event.payload);
        expect(
          (connector.call as CallMock).mock.calls.some(([, method]) => method === 'evmGetAddress')
        ).toBe(false);
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SAVE_DEVICE_BINDING,
          payload: { requestId: event.payload.requestId, saved },
        });
      });
      const result = await adapter.evmGetAddress('', 'safe-7', {
        path: "m/44'/60'/0'/0/0",
        useEmptyPassphrase: true,
        extra: { dbDeviceId: 'binding-record' },
      });
      expect(save).toHaveBeenCalledTimes(1);
      // The device identity was checked before the binding was offered, so a host
      // that could not file the binding away does not invalidate the address.
      expect(result.success).toBe(true);
      expect(
        (connector.call as CallMock).mock.calls.some(([, method]) => method === 'evmGetAddress')
      ).toBe(true);
    }
  );

  it('reports why the host denied device permission', async () => {
    const { adapter } = setup();
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: false, reason: 'bluetoothTurnedOff' },
      });
    });
    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });
    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.DevicePermissionDenied,
        params: { permissionDeniedReason: 'bluetoothTurnedOff' },
      },
    });
    await adapter.dispose();
  });

  it('asks the host for device permission before scanning and fails a denied scan', async () => {
    const { connector, adapter } = setup();
    const permissionRequested = jest.fn(() => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: false, reason: 'bluetoothTurnedOff' },
      });
    });
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, permissionRequested);

    await expect(adapter.searchDeviceTargets()).rejects.toMatchObject({
      code: HardwareErrorCode.DevicePermissionDenied,
    });
    expect(permissionRequested).toHaveBeenCalledTimes(1);
    expect(connector.searchDevices).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('does not open BLE binding for a wallet the host marks USB-only', async () => {
    const { connector, adapter } = setup();
    (connector.searchDevices as SearchDevicesMock).mockResolvedValue([]);
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: true },
      });
    });
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    const result = await adapter.evmGetAddress('', 'safe-3', {
      path: "m/44'/60'/0'/0/0",
      useEmptyPassphrase: true,
      knownConnections: [],
      supportedTransports: ['usb'],
    });
    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.DeviceNotFound,
        error: expect.stringContaining('no Bluetooth transport'),
      },
    });
    expect(select).not.toHaveBeenCalled();
    expect(
      (connector.searchDevices as SearchDevicesMock).mock.calls.some(
        ([options]) => options?.transportType === 'ble'
      )
    ).toBe(false);
  });

  it.each([
    ['BLE-only: no USB permission, scan or probe; the saved BLE endpoint is used', ['ble'], true],
    ['USB-only: the saved BLE endpoint is never opened', ['usb'], false],
  ] as const)(
    'keeps identity routing inside supportedTransports (%s)',
    async (_title, supportedTransports, reachesBle) => {
      const connector: IConnector = {
        ...createConnector(),
        availableTransports: ['usb', 'ble'],
      };
      // A plugged USB device would satisfy a USB-only call; without one, only the BLE endpoint is left.
      (connector.searchDevices as SearchDevicesMock).mockImplementation(async options =>
        options?.transportType === 'usb' && reachesBle
          ? [{ connectId: 'usb-safe-7', deviceId: '', name: 'Trezor USB', connectionType: 'usb' }]
          : []
      );
      v1Session(connector);
      const { adapter } = setup(connector);
      const permissionRequests: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, event => {
        permissionRequests.push(event.payload);
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await adapter.evmGetAddress('', 'safe-7', {
        ...EVM_PARAMS,
        knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
        supportedTransports,
      });

      const searchedTransports = (connector.searchDevices as SearchDevicesMock).mock.calls.map(
        ([options]) => options?.transportType
      );
      const connected = (connector.connect as ConnectMock).mock.calls.map(([id]) => id);
      if (reachesBle) {
        expect(result.success).toBe(true);
        expect(searchedTransports).not.toContain('usb');
        expect(connected).toEqual(['safe-7']);
        expect(permissionRequests).not.toContainEqual(
          expect.objectContaining({ transport: 'usb' })
        );
      } else {
        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceNotFound },
        });
        expect(connected).not.toContain('safe-7');
      }
      await adapter.dispose();
    }
  );

  it('keeps an all-network identity preflight inside supportedTransports without known connections', async () => {
    const connector: IConnector = {
      ...createConnector(),
      availableTransports: ['usb', 'ble'],
    };
    (connector.searchDevices as SearchDevicesMock).mockImplementation(async options =>
      options?.transportType === 'usb'
        ? [{ connectId: 'usb-safe-7', deviceId: '', name: 'Trezor USB', connectionType: 'usb' }]
        : []
    );
    v1Session(connector);
    const { adapter } = setup(connector);
    const permissionRequests: unknown[] = [];
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, event => {
      permissionRequests.push(event.payload);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: true },
      });
    });

    const result = await adapter.allNetworkGetAddress('', 'safe-7', {
      useEmptyPassphrase: true,
      supportedTransports: ['ble'],
      allowDeviceSelection: false,
      bundle: [ETH_ITEM],
    });

    const searchedTransports = (connector.searchDevices as SearchDevicesMock).mock.calls.map(
      ([options]) => options?.transportType
    );
    expect(result.success).toBe(false);
    expect(searchedTransports).not.toContain('usb');
    expect(connector.connect).not.toHaveBeenCalledWith('usb-safe-7', expect.anything());
    expect(permissionRequests).not.toContainEqual(expect.objectContaining({ transport: 'usb' }));
    await adapter.dispose();
  });

  it('carries opaque context through explicit binding before the wallet call runs', async () => {
    const { connector, adapter } = setup();
    const extra = { dbDeviceId: 'db-trezor' };
    const save = acknowledgeBindings(adapter);
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      expect(event.payload).toMatchObject({
        extra,
        context: { kind: 'bind-connection', transport: 'ble', reason: 'missing-binding' },
      });
      expect(save).not.toHaveBeenCalled();
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, sdkConnectId: 'safe-7' },
      });
    });
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockImplementationOnce(async (_session, _method, params) => {
        expect(save).toHaveBeenCalledTimes(1);
        expect(params).not.toHaveProperty('extra');
        expect(params).not.toHaveProperty('knownConnections');
        expect(params).not.toHaveProperty('allowDeviceSelection');
        return { address: 'verified-address' };
      });
    const result = await adapter.evmGetAddress('stale-usb', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      useEmptyPassphrase: true,
      knownConnections: [],
      extra,
    });
    expect(result.success).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({
      requestId: expect.any(String),
      selectionRequestId: expect.any(String),
      connection: { transport: 'ble', connectId: 'safe-7' },
      identity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      extra,
    });
  });

  it('does not save a selected binding when the requested passphrase wallet differs', async () => {
    const { connector, adapter } = setup();
    const verified = acknowledgeBindings(adapter);
    const select = selectDevice(adapter);
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockResolvedValueOnce({ publicKey: 'different-wallet' });
    const result = await adapter.evmGetAddress('', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      passphraseState: 'expected-wallet-state',
      knownConnections: [],
      extra: { dbDeviceId: 'db-trezor' },
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.PassphraseStateMismatch },
    });
    expect(verified).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalledWith(
      expect.any(String),
      'evmGetAddress',
      expect.anything()
    );
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    v1Session(connector);
    const retry = await adapter.evmGetAddress('', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      useEmptyPassphrase: true,
      knownConnections: [],
      extra: { dbDeviceId: 'db-trezor' },
    });
    expect(retry.success).toBe(true);
    const selectionIds = select.mock.calls.map(([event]) => event.payload.requestId);
    expect(selectionIds).toHaveLength(2);
    expect(selectionIds[0]).not.toBe(selectionIds[1]);
    expect(verified).toHaveBeenCalledTimes(1);
    expect(verified).toHaveBeenCalledWith(
      expect.objectContaining({ selectionRequestId: selectionIds[1] })
    );
  });

  it('does not open a selection after cancellation during a BLE scan', async () => {
    const { connector, adapter } = setup();
    const scan = deferNext<Awaited<ReturnType<IConnector['searchDevices']>>>();
    (connector.searchDevices as SearchDevicesMock).mockImplementation(scan.next);
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    const operation = adapter.evmGetAddress('', 'safe-7', { ...EVM_PARAMS, knownConnections: [] });
    await scan.started;
    adapter.cancel();
    scan.resolve([{ connectId: 'safe-7', name: 'Trezor Safe 7', connectionType: 'ble' }]);
    expect(await operation).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect(select).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('does not let a cancelled scan overwrite a newer verified session', async () => {
    const { connector, adapter } = setup();
    const scan = deferNext<Awaited<ReturnType<IConnector['searchDevices']>>>();
    const descriptors = [
      { connectId: 'safe-7', deviceId: '', name: 'Trezor Safe 7', connectionType: 'ble' as const },
    ];
    (connector.searchDevices as SearchDevicesMock)
      .mockImplementationOnce(scan.next)
      .mockResolvedValue(descriptors);
    (connector.call as CallMock).mockImplementation(async (_session, method) =>
      method === '__thpCreateSession' ? { protocol: 'v1' } : { address: 'verified-address' }
    );
    acknowledgeBindings(adapter);
    const select = selectDevice(adapter);
    const params = { path: "m/44'/60'/0'/0/0", useEmptyPassphrase: true, knownConnections: [] };
    const first = adapter.evmGetAddress('', 'safe-7', params);
    await scan.started;
    adapter.cancel();
    expect(await first).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect((await adapter.evmGetAddress('', 'safe-7', params)).success).toBe(true);
    scan.resolve(descriptors);
    await new Promise(resolve => setImmediate(resolve));
    expect(
      (
        await adapter.evmGetAddress('', 'safe-7', {
          ...params,
          knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
        })
      ).success
    ).toBe(true);
    expect(select).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledTimes(1);
    await adapter.searchDevices({ transportType: 'ble' });
    expect((await adapter.evmGetAddress('', 'safe-7', params)).success).toBe(true);
    expect(connector.connect).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('returns cancellation before a selected raw call finishes while retaining safe teardown', async () => {
    const { connector, adapter } = setup();
    const call = deferNext<unknown>();
    (connector.call as CallMock).mockImplementation(async (_session, method) => {
      if (method === '__thpCreateSession') return { protocol: 'v1' };
      return call.next();
    });
    acknowledgeBindings(adapter);
    selectDevice(adapter);
    const operation = adapter.evmGetAddress('', 'safe-7', { ...EVM_PARAMS, knownConnections: [] });
    await call.started;
    adapter.cancel();
    expect(await operation).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect(connector.disconnect).not.toHaveBeenCalled();
    call.resolve({ address: 'verified-address' });
    await adapter.dispose();
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
  });

  it('consumes a connection failure that arrives after cancellation', async () => {
    const { connector, adapter } = setup();
    const connect = deferNext<ConnectorSession>();
    (connector.connect as ConnectMock).mockImplementationOnce(connect.next);
    selectDevice(adapter);
    const operation = adapter.evmGetAddress('', 'safe-7', { ...EVM_PARAMS, knownConnections: [] });
    await connect.started;
    adapter.cancel();
    expect(await operation).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    connect.reject(new Error('Synthetic late handshake failure'));
    await new Promise(resolve => setImmediate(resolve));
    await adapter.dispose();
    expect(connector.disconnect).not.toHaveBeenCalled();
  });

  it('reselects and saves a binding after passphrase discovery verification fails', async () => {
    const { connector, adapter } = setup();
    const verified = acknowledgeBindings(adapter);
    const select = selectDevice(adapter);
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockResolvedValueOnce({ publicKey: 'different-wallet' })
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockResolvedValueOnce({ publicKey: 'expected-wallet-state' });
    const context = {
      knownConnections: [],
      extra: { dbDeviceId: 'db-trezor' },
      expectedDeviceIdentity: {
        vendor: 'trezor' as const,
        type: 'deviceId' as const,
        value: 'safe-7',
      },
    };
    expect(await adapter.getPassphraseState('', 'expected-wallet-state', context)).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.PassphraseStateMismatch },
    });
    expect(verified).not.toHaveBeenCalled();
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    expect(await adapter.getPassphraseState('', 'expected-wallet-state', context)).toMatchObject({
      success: true,
    });
    expect(select).toHaveBeenCalledTimes(2);
    expect(verified).toHaveBeenCalledTimes(1);
    expect(verified).toHaveBeenCalledWith(
      expect.objectContaining({
        selectionRequestId: select.mock.calls[1][0].payload.requestId,
      })
    );
    await adapter.dispose();
  });

  it('uses the call-provided BLE hint directly and does not scan when selection is disabled', async () => {
    const { connector, adapter } = setup();
    v1Session(connector);
    const result = await adapter.evmGetAddress('stale-usb', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      useEmptyPassphrase: true,
      knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
      allowDeviceSelection: false,
    });
    expect(result.success).toBe(true);
    expect(connector.searchDevices).not.toHaveBeenCalled();
    expect(connector.connect).toHaveBeenCalledWith('safe-7', { transportType: 'ble' });
  });

  it('does not rebind an unavailable saved BLE endpoint', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('Not advertising'), { code: HardwareErrorCode.DeviceNotFound })
    );
    const selection = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, selection);
    const result = await adapter.evmGetAddress('', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      useEmptyPassphrase: true,
      knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(selection).not.toHaveBeenCalled();
    expect(connector.searchDevices).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('terminates binding UI when passphrase resolution fails after a good selection', async () => {
    const { connector, adapter } = setup();
    const status = jest.fn();
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
    selectDevice(adapter);
    // Selection and identity both succeed; the wallet session is what fails.
    // Releasing the device is not the same as closing the dialog the user is
    // watching - without a terminal status it sits on "verifying" forever.
    (connector.call as CallMock).mockImplementation(async (_session, method) => {
      if (method === 'createAppSession') throw new Error('wallet session failed');
      return { address: 'verified-address' };
    });

    const result = await adapter.getPassphraseState('', undefined, {
      expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      knownConnections: [],
    });

    expect(result.success).toBe(false);
    expect(status).toHaveBeenLastCalledWith({
      type: UI_REQUEST.DEVICE_BINDING_STATUS,
      payload: { selectionRequestId: expect.any(String), status: 'failed' },
    });
  });

  it('terminates binding UI when a selected BLE endpoint fails to connect', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('Not advertising'), { code: HardwareErrorCode.DeviceNotFound })
    );
    const status = jest.fn();
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
    selectDevice(adapter);
    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });
    expect(result.success).toBe(false);
    expect(status).toHaveBeenLastCalledWith({
      type: UI_REQUEST.DEVICE_BINDING_STATUS,
      payload: { selectionRequestId: expect.any(String), status: 'failed' },
    });
  });

  it('does not fall back to BLE when a discovered USB endpoint disappears', async () => {
    const connector: IConnector = { ...createConnector(), availableTransports: ['usb', 'ble'] };
    (connector.searchDevices as SearchDevicesMock).mockResolvedValue([
      { connectId: 'usb-unplugged', connectionType: 'usb', name: 'Trezor USB' },
    ]);
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('USB was unplugged'), { code: HardwareErrorCode.DeviceNotFound })
    );
    v1Session(connector);
    const adapter = new TrezorAdapter(connector, {
      knownDeviceConnections: [{ deviceId: 'safe-7', bleConnectId: 'safe-7' }],
    });

    const result = await adapter.evmGetAddress('', 'safe-7', EVM_PARAMS);

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(connector.connect).toHaveBeenNthCalledWith(1, 'usb-unplugged', { transportType: 'usb' });
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('prefers identity-matched USB over a known BLE binding', async () => {
    const connector = createSeriallessUsbConnector();
    v1Session(connector);
    const adapter = new TrezorAdapter(connector, {
      knownDeviceConnections: [{ deviceId: 'expected-device-id', bleConnectId: 'known-ble' }],
    });

    const result = await adapter.evmGetAddress('', 'expected-device-id', EVM_PARAMS);

    expect(result.success).toBe(true);
    // Match on the first argument only: connect may be called with or without options.
    expect((connector.connect as ConnectMock).mock.calls.map(([id]) => id)).not.toContain(
      'known-ble'
    );
    expect(connector.call).toHaveBeenLastCalledWith(
      'trezor-webusb-1209-53c1-1-session',
      'evmGetAddress',
      expect.any(Object)
    );
  });

  it.each([
    [
      'rejects a stale selection response before connecting',
      { sdkConnectId: 'not-in-this-scan' },
      HardwareErrorCode.DeviceNotFound,
    ],
    [
      'cancels an unbound BLE selection without opening a device',
      { cancelled: true },
      HardwareErrorCode.UserAborted,
    ],
  ] as const)('%s', async (_title, selection, code) => {
    const { connector, adapter } = setup();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event =>
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { ...selection, requestId: event.payload.requestId },
      })
    );

    const result = await adapter.evmGetAddress('', 'safe-7', EVM_PARAMS);

    expect(result).toMatchObject({ success: false, payload: { code } });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('never dispatches or persists a selected BLE device with a different identity', async () => {
    const { connector, adapter } = setup();
    const verified = acknowledgeBindings(adapter);
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      if (event.payload.rejectedConnectId) {
        expect(event.payload.rejectedConnectId).toBe('safe-7');
        expect(event.payload.devices).toEqual([]);
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { cancelled: true, requestId: event.payload.requestId },
        });
        return;
      }
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { sdkConnectId: 'safe-7', requestId: event.payload.requestId },
      });
    });

    const result = await adapter.evmGetAddress('', 'another-device', EVM_PARAMS);

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect(connector.call).not.toHaveBeenCalled();
    expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
    expect(verified).not.toHaveBeenCalled();
  });

  it('uses the exact server challenge and returns the raw attestation proof', async () => {
    const { connector, adapter } = setup();
    const challenge = 'ab'.repeat(32);
    const proof = {
      optiga_certificates: ['00'],
      optiga_signature: '11',
    };
    (connector.call as CallMock)
      .mockResolvedValueOnce({ internal_model: 'T3W1' })
      .mockResolvedValueOnce(proof);

    const result = await adapter.verifyDeviceAuthenticity('safe-7', { challenge });

    expect(connector.call).toHaveBeenNthCalledWith(2, 'safe-7-session', 'authenticateDevice', {
      challenge,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.payload).toMatchObject({
        vendor: 'trezor',
        trezorProof: {
          challenge,
          deviceModel: 'T3W1',
          proof,
        },
      });
    }
  });

  it.each([
    [
      'rejects a malformed server challenge before connecting to the device',
      { challenge: 'abcd' },
      'Device authenticity challenge must be exactly 32 bytes encoded as hex',
    ],
    [
      'never allows debug roots in a server-challenge reward flow',
      { challenge: 'ab'.repeat(32), dangerouslyAllowDebugKeys: true },
      'Debug attestation roots cannot be used with a server challenge',
    ],
  ])('%s', async (_title, options, error) => {
    const { connector, adapter } = setup();

    const result = await adapter.verifyDeviceAuthenticity('safe-7', options);

    expect(result).toEqual({
      success: false,
      payload: {
        code: HardwareErrorCode.InvalidParams,
        error,
        recovery: { scope: 'not-recoverable' },
      },
    });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('returns device search targets without opening a device session', async () => {
    const { connector, adapter } = setup();

    const targets = await adapter.searchDeviceTargets({ waitForAllTransports: true });

    expect(connector.searchDevices).toHaveBeenCalledWith({ waitForAll: true });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(targets).toEqual([
      expect.objectContaining({
        searchTargetId: 'safe-7',
        searchTargetReusePolicy: 'current-discovery',
        vendor: 'trezor',
        connectionType: 'ble',
        kind: 'physical',
      }),
    ]);
  });

  it('marks only a stable discovery locator as reconnectable', async () => {
    const { connector, adapter } = setup();
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([
      {
        connectId: 'trezor-usb-serial',
        deviceId: '',
        name: 'Trezor USB',
        model: 'T3W1',
        connectionType: 'usb',
        capabilities: { persistentDeviceIdentity: true },
      },
    ]);

    const targets = await adapter.searchDeviceTargets();

    expect(targets[0]).toMatchObject({
      searchTargetId: 'trezor-usb-serial',
      searchTargetReusePolicy: 'reconnectable',
    });
  });

  it('connects without deriving public data and exposes info through the operation', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockResolvedValueOnce(
      trezorSession('safe-7-session', {
        firmwareVersion: '2.8.0',
        raw: { features: { device_id: 'TREZOR-DEVICE-ID' } },
      })
    );

    const result = await adapter.connectDevice('safe-7');

    expect(connector.connect).toHaveBeenCalledWith('safe-7');
    expect(connector.call).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: true,
      payload: expect.any(String),
    });
    if (!result.success) return;
    expect(parseHardwareRuntimeId(result.payload)).toMatchObject({
      kind: 'operation',
      vendor: 'trezor',
    });
    await expect(adapter.getDeviceInfo(result.payload, '')).resolves.toEqual({
      success: true,
      payload: expect.objectContaining({
        vendor: 'trezor',
        connectId: 'safe-7',
        deviceId: 'safe-7',
      }),
    });
  });

  it('fails an ended operation without reconnecting', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    await adapter.releaseOperation(operationId);
    jest.clearAllMocks();

    const result = await adapter.evmGetAddress(operationId, '', {
      path: "m/44'/60'/0'/0/0",
      operationId,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.OperationEnded);
    }
    expect(connector.searchDevices).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('retires an older operation when the same target is selected again', async () => {
    const { adapter } = setup();
    const first = await adapter.connectDevice('safe-7');
    const second = await adapter.connectDevice('safe-7');
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    if (!first.success || !second.success) return;

    const oldInfo = await adapter.getDeviceInfo(first.payload, '');
    expect(oldInfo.success).toBe(false);
    if (!oldInfo.success) {
      expect(oldInfo.payload.code).toBe(HardwareErrorCode.OperationEnded);
    }
    await expect(adapter.getDeviceInfo(second.payload, '')).resolves.toEqual({
      success: true,
      payload: expect.objectContaining({ connectId: 'safe-7' }),
    });
  });

  it('does not disconnect the replacement operation when the retired owner ends late', async () => {
    const { connector, adapter } = setup();
    const first = await adapter.connectDevice('safe-7');
    const second = await adapter.connectDevice('safe-7');
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    if (!first.success || !second.success) return;
    jest.clearAllMocks();

    await adapter.releaseOperation(first.payload);

    expect(connector.disconnect).not.toHaveBeenCalled();
    await expect(adapter.getDeviceInfo(second.payload, '')).resolves.toEqual({
      success: true,
      payload: expect.objectContaining({ connectId: 'safe-7' }),
    });

    await adapter.releaseOperation(second.payload);
    expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
  });

  it('rejects conflicting positional and common operation ids', async () => {
    const { connector, adapter } = setup();
    const first = await adapter.connectDevice('safe-7');
    const second = await adapter.connectDevice('safe-5');
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    if (!first.success || !second.success) return;
    jest.clearAllMocks();

    const result = await adapter.evmGetAddress(first.payload, 'trezor-1', {
      path: "m/44'/60'/0'/0/0",
      showOnDevice: false,
      useEmptyPassphrase: true,
      operationId: second.payload,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.InvalidParams);
    }
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('rejects a different physical device before executing a wallet method', async () => {
    const { connector, adapter } = setup();

    const result = await adapter.evmGetAddress('safe-7', 'different-trezor', EVM_SILENT_PARAMS);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload).toMatchObject({
        code: HardwareErrorCode.DeviceMismatch,
        params: { expected: 'different-trezor', actual: 'safe-7' },
      });
    }
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('finds the expected serialless USB device before an operation-first wallet call', async () => {
    const connector = createSeriallessUsbConnector();
    v1Session(connector, { address: '0x1234' });
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.evmGetAddress('', 'expected-device-id', EVM_SILENT_PARAMS);

    expect(connector.connect).toHaveBeenNthCalledWith(1, 'trezor-webusb-1209-53c1-0', {
      transportType: 'usb',
    });
    expect(connector.disconnect).toHaveBeenCalledWith('trezor-webusb-1209-53c1-0-session');
    expect(connector.connect).toHaveBeenNthCalledWith(2, 'trezor-webusb-1209-53c1-1', {
      transportType: 'usb',
    });
    expect(result).toEqual({
      success: true,
      payload: { address: '0x1234' },
    });
    expect(connector.call).toHaveBeenCalledWith(
      'trezor-webusb-1209-53c1-1-session',
      'evmGetAddress',
      expect.any(Object)
    );
  });

  it('reports a search mismatch, not a device mismatch, when no connected unit is the wallet', async () => {
    const connector = createSeriallessUsbConnector();
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.evmGetAddress(
      '',
      'a-wallet-that-is-not-plugged-in',
      EVM_SILENT_PARAMS
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      // Nothing about the known wallet changed, so this must not surface as
      // DeviceMismatch, whose remedy is re-selecting rather than a cable swap.
      expect(result.payload.code).toBe(HardwareErrorCode.DeviceSearchMismatch);
      expect(result.payload.params).toEqual({
        connectedDeviceIds: ['wrong-device-id', 'expected-device-id'],
      });
    }
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('keeps every all-network item on the bundle device even when an item names another operation', async () => {
    const devices: Record<string, string> = { 'usb-A': 'DEVICE-A', 'usb-B': 'DEVICE-B' };
    const connector: IConnector = { ...createConnector(), connectionType: 'usb' };
    (connector.connect as ConnectMock).mockImplementation(connectId =>
      Promise.resolve(
        trezorSession(connectId ?? '', {
          model: 'T2T1',
          firmwareVersion: '2.8.0',
          deviceId: devices[connectId ?? ''],
          connectId: connectId ?? '',
          connectionType: 'usb',
        })
      )
    );
    (connector.call as CallMock).mockImplementation((sessionId: string, method: string) => {
      if (method === 'getFeatures') {
        return Promise.resolve({ device_id: devices[sessionId], unlocked: true });
      }
      if (method === 'evmGetAddress') {
        return Promise.resolve({ address: `addr-from-${devices[sessionId]}` });
      }
      return Promise.resolve({ protocol: 'v1' });
    });
    const adapter = new TrezorAdapter(connector);
    const opB = await adapter.connectDevice('usb-B');
    expect(opB.success).toBe(true);
    if (!opB.success) return;

    const result = await adapter.allNetworkGetAddress('usb-A', 'DEVICE-A', {
      useEmptyPassphrase: true,
      bundle: [
        {
          network: 'evm',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
          operationId: opB.payload,
        },
      ],
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.payload[0]).toMatchObject({
      success: true,
      payload: { address: 'addr-from-DEVICE-A' },
    });
    expect(
      (connector.call as CallMock).mock.calls.some(
        ([sessionId, method]) => sessionId === 'usb-B' && method === 'evmGetAddress'
      )
    ).toBe(false);
  });

  it('keeps an open session while probing USB candidates for an absent wallet', async () => {
    const connector = createSeriallessUsbConnector();
    const adapter = new TrezorAdapter(connector);
    const connected = await adapter.connectDevice('trezor-webusb-1209-53c1-0');
    expect(connected.success).toBe(true);
    if (!connected.success) return;

    const result = await adapter.evmGetAddress(
      '',
      'a-wallet-that-is-not-plugged-in',
      EVM_SILENT_PARAMS
    );

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceSearchMismatch },
    });
    // Only the session the probe opened is torn down.
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    expect(connector.disconnect).toHaveBeenCalledWith('trezor-webusb-1209-53c1-1-session');

    const followUp = await adapter.evmGetAddress(connected.payload, '', EVM_SILENT_PARAMS);
    expect(followUp.success).toBe(true);
    expect(connector.call).toHaveBeenLastCalledWith(
      'trezor-webusb-1209-53c1-0-session',
      'evmGetAddress',
      expect.any(Object)
    );
  });

  it('does not claim the wrong device when no candidate could be opened at all', async () => {
    const connector = createSeriallessUsbConnector();
    (connector.connect as ConnectMock).mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error('gone'), { code: HardwareErrorCode.DeviceDisconnected })
      )
    );
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.evmGetAddress('', 'expected-device-id', EVM_SILENT_PARAMS);

    expect(result.success).toBe(false);
    if (!result.success) {
      // No identity was ever read, so asserting the wrong unit is plugged in
      // would point the user at the wrong remedy.
      expect(result.payload.code).toBe(HardwareErrorCode.DeviceNotFound);
      expect(result.payload.params).toBeUndefined();
    }
  });

  it('keeps an all-network operation on the serialless USB device selected by identity', async () => {
    const connector = createSeriallessUsbConnector();
    (connector.call as CallMock)
      .mockResolvedValueOnce({ device_id: 'expected-device-id' })
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockResolvedValueOnce({ address: '0x1234', path: "m/44'/60'/0'/0/0" });
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.allNetworkGetAddress('', 'expected-device-id', {
      useEmptyPassphrase: true,
      bundle: [ETH_ITEM],
    });

    expect(result.success).toBe(true);
    expect(connector.disconnect).toHaveBeenCalledWith('trezor-webusb-1209-53c1-0-session');
    expect((connector.call as CallMock).mock.calls.map(([sessionId]) => sessionId)).toEqual([
      'trezor-webusb-1209-53c1-1-session',
      'trezor-webusb-1209-53c1-1-session',
      'trezor-webusb-1209-53c1-1-session',
    ]);
  });

  it('does not open another serialless candidate after connector initialization fails', async () => {
    const connector = createSeriallessUsbConnector();
    (connector.connect as ConnectMock).mockReset().mockRejectedValueOnce(
      Object.assign(new Error('first candidate transport failed'), {
        code: HardwareErrorCode.TransportError,
      })
    );
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.evmGetAddress('', 'expected-device-id', EVM_SILENT_PARAMS);

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.TransportError },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledWith('trezor-webusb-1209-53c1-0', {
      transportType: 'usb',
    });
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('finds the expected serialless USB device before a device-manager mutation', async () => {
    const connector = createSeriallessUsbConnector();
    (connector.call as CallMock).mockResolvedValueOnce({ message: 'Success' });
    const adapter = new TrezorAdapter(connector);

    const result = await adapter.changePin(
      '',
      { remove: false },
      {
        expectedDeviceIdentity: {
          vendor: 'trezor',
          type: 'deviceId',
          value: 'expected-device-id',
        },
      }
    );

    expect(result).toEqual({ success: true, payload: { message: 'Success' } });
    expect(connector.disconnect).toHaveBeenCalledWith('trezor-webusb-1209-53c1-0-session');
    expect(connector.call).toHaveBeenCalledWith('trezor-webusb-1209-53c1-1-session', 'changePin', {
      remove: false,
    });
  });

  it('ends a pinned operation when its transport disconnects without reconnecting', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    (connector.call as CallMock).mockRejectedValueOnce(
      Object.assign(new Error('disconnected'), {
        code: HardwareErrorCode.DeviceDisconnected,
      })
    );
    jest.clearAllMocks();

    const result = await adapter.evmGetAddress(operationId, '', {
      path: "m/44'/60'/0'/0/0",
      operationId,
      useEmptyPassphrase: true,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.OperationEnded);
    }
    expect(connector.searchDevices).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
  });

  it('cancels the active job without terminating its operation', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    adapter.cancel(operationId);

    expect(connector.cancel).toHaveBeenCalledWith('safe-7-session');
    const info = await adapter.getDeviceInfo(operationId, '');
    expect(info.success).toBe(true);
    await adapter.releaseOperation(operationId);
  });

  it('maps WebUSB transfer errors during connect to TransportError', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      new Error("Failed to execute 'transferIn' on 'USBDevice': A transfer error has occurred.")
    );

    const result = await adapter.connectDevice('safe-7');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.TransportError);
      expect(result.payload.error).toContain('transferIn');
    }
  });

  it('retries once when an interrupted THP handshake leaves one malformed frame', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('Malformed protocol format'), {
        name: 'TrezorProtocolError',
        code: 'Malformed protocol format',
      })
    );

    await expect(adapter.connectDevice('safe-7')).resolves.toEqual({
      success: true,
      payload: expect.any(String),
    });
    expect(connector.connect).toHaveBeenCalledTimes(2);
  });

  it('does not retry unrelated Trezor protocol errors', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockRejectedValueOnce(
      Object.assign(new Error('Unexpected protocol version'), {
        name: 'TrezorProtocolError',
        code: 'Unexpected protocol version',
      })
    );

    const result = await adapter.connectDevice('safe-7');

    expect(result.success).toBe(false);
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('emits request and failed response logs with the device error details', async () => {
    const { connector, adapter } = setup();
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockRejectedValueOnce(
        Object.assign(new Error('Failure_ActionCancelled'), {
          code: 'Failure_ActionCancelled',
        })
      );
    const logs: string[] = [];
    const unsubscribe = onSdkEvent(event => {
      if (event.type === 'log') {
        logs.push(event.message);
      }
    });

    try {
      const result = await adapter.btcSignMessage('safe-7', 'safe-7', {
        path: "m/84'/0'/0'/0/0",
        coin: 'Bitcoin',
        message: 'hello',
        useEmptyPassphrase: true,
      });

      expect(result).toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.UserRejected,
          error: 'Failure_ActionCancelled',
          origin: 'device',
        },
      });
      expect(logs.some(log => log.includes('[TrezorAdapter][REQ]'))).toBe(true);
      expect(logs.some(log => log.includes('"method":"btcSignMessage"'))).toBe(true);
      // Signing bodies keep their path but reduce the message to length + hash.
      expect(logs.some(log => log.includes('"message":"hello"'))).toBe(false);
      expect(logs.some(log => log.includes('hello'))).toBe(false);
      const reqLine = logs.find(log => log.startsWith('[TrezorAdapter][REQ]'));
      expect(reqLine).toContain(`"path":"m/84'/0'/0'/0/0"`);
      expect(reqLine).toContain('"message":"<str len=5 sha256=');
      expect(logs.some(log => log.includes('[TrezorAdapter][RES]'))).toBe(true);
      expect(logs.some(log => log.includes('"success":false'))).toBe(true);
      expect(logs.some(log => log.includes('[TrezorAdapter][ERROR]'))).toBe(true);
      expect(logs.some(log => log.includes('"code":"Failure_ActionCancelled"'))).toBe(true);
      expect(logs.some(log => log.includes('Failure_ActionCancelled'))).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  describe('[REQ]/[RES] log summaries', () => {
    const XPUB =
      'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz';
    const PUBKEY = `02${'ab'.repeat(32)}`;
    const CHAIN_CODE = 'cd'.repeat(32);
    const EVM_ADDRESS = '0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b9f0e';
    const SOL_ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const TX_DATA = `0xa9059cbb${'00'.repeat(12)}${'ee'.repeat(20)}${'00'.repeat(31)}01`;
    const SIGNED_TX = `0x02f8${'5a'.repeat(100)}`;
    const SIG_R = `0x${'11'.repeat(32)}`;
    const SIG_S = `0x${'22'.repeat(32)}`;

    function mockDevice(connector: IConnector, results: Record<string, unknown>) {
      (connector.call as CallMock).mockImplementation(async (_sessionId, method) => {
        if (method === '__thpCreateSession') {
          return { protocol: 'thp', thpSessionId: 'session-empty' };
        }
        if (method in results) return results[method];
        return {};
      });
    }

    async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
      const logs: string[] = [];
      const unsubscribe = onSdkEvent(event => {
        if (event.type === 'log') logs.push(event.message);
      });
      try {
        await run();
      } finally {
        unsubscribe();
      }
      return logs;
    }

    const lineOf = (logs: string[], tag: 'REQ' | 'RES', method: string) =>
      logs.find(
        log => log.startsWith(`[TrezorAdapter][${tag}]`) && log.includes(`"method":"${method}"`)
      );

    it('btcGetPublicKey logs the path and key lengths, never the xpub, public key or chain code', async () => {
      const { connector, adapter } = setup();
      mockDevice(connector, {
        btcGetPublicKey: {
          xpub: XPUB,
          publicKey: PUBKEY,
          chainCode: CHAIN_CODE,
          fingerprint: 1234,
          depth: 3,
          path: "m/84'/0'/0'",
          node: { public_key: PUBKEY, chain_code: CHAIN_CODE },
        },
      });

      let result: unknown;
      const logs = await captureLogs(async () => {
        result = await adapter.btcGetPublicKey('safe-7', 'safe-7', {
          path: "m/84'/0'/0'",
          coin: 'btc',
          useEmptyPassphrase: true,
        });
      });

      expect(result).toMatchObject({ success: true, payload: { xpub: XPUB } });
      const req = lineOf(logs, 'REQ', 'btcGetPublicKey');
      const res = lineOf(logs, 'RES', 'btcGetPublicKey');
      expect(req).toContain(`"path":"m/84'/0'/0'"`);
      expect(res).toContain(`"path":"m/84'/0'/0'"`);
      expect(res).toContain(`"xpub":"xpub… len=${XPUB.length}"`);
      expect(res).toContain(`"publicKey":"… len=${PUBKEY.length}"`);
      expect(res).toContain(`"chainCode":"… len=${CHAIN_CODE.length}"`);
      expect(res).toContain(`"chain_code":"… len=${CHAIN_CODE.length}"`);
      const text = logs.join('\n');
      expect(text).not.toContain(XPUB.slice(0, 12));
      expect(text).not.toContain(PUBKEY);
      expect(text).not.toContain(CHAIN_CODE);
    });

    it('evmGetAddress logs the path and a masked address', async () => {
      const { connector, adapter } = setup();
      mockDevice(connector, { evmGetAddress: { address: EVM_ADDRESS, path: EVM_PATH } });

      let result: unknown;
      const logs = await captureLogs(async () => {
        result = await adapter.evmGetAddress('safe-7', 'safe-7', EVM_PARAMS);
      });

      expect(result).toMatchObject({ success: true, payload: { address: EVM_ADDRESS } });
      expect(lineOf(logs, 'REQ', 'evmGetAddress')).toContain(`"path":"${EVM_PATH}"`);
      const res = lineOf(logs, 'RES', 'evmGetAddress');
      expect(res).toContain(`"path":"${EVM_PATH}"`);
      expect(res).toContain('"address":"0x1a2b…9f0e"');
      expect(logs.join('\n')).not.toContain(EVM_ADDRESS.slice(2, 14));
    });

    it('allNetworkGetAddress item logs mask every address and key', async () => {
      const { connector, adapter } = setup();
      mockDevice(connector, {
        btcGetPublicKey: { xpub: XPUB, publicKey: PUBKEY, chainCode: CHAIN_CODE },
        evmGetAddress: { address: EVM_ADDRESS, path: EVM_PATH },
        solGetAddress: { address: SOL_ADDRESS, path: "m/44'/501'/0'/0'" },
        getFeatures: { device_id: 'trezor-device-uuid-abc' },
      });

      let result: unknown;
      const logs = await captureLogs(async () => {
        result = await adapter.allNetworkGetAddress('safe-7', '', {
          useEmptyPassphrase: true,
          bundle: [
            ETH_ITEM,
            {
              network: 'sol',
              methodName: 'solGetAddress',
              path: "m/44'/501'/0'/0'",
              showOnDevice: false,
            },
          ],
        });
      });

      expect(result).toMatchObject({ success: true });
      const evmRes = lineOf(logs, 'RES', 'evmGetAddress');
      const solRes = lineOf(logs, 'RES', 'solGetAddress');
      expect(evmRes).toContain(`"path":"${EVM_PATH}"`);
      expect(evmRes).toContain('"address":"0x1a2b…9f0e"');
      expect(solRes).toContain(`"path":"m/44'/501'/0'/0'"`);
      expect(solRes).toContain('"address":"9xQeWv…VFin"');
      const text = logs.join('\n');
      expect(text).not.toContain(EVM_ADDRESS.slice(2, 14));
      expect(text).not.toContain(SOL_ADDRESS.slice(0, 12));
      expect(text).not.toContain(XPUB.slice(0, 12));
      expect(text).not.toContain(PUBKEY);
    });

    it('evmSignTransaction logs path, chain and payload length + hash instead of [redacted]', async () => {
      const { connector, adapter } = setup();
      mockDevice(connector, {
        evmSignTransaction: { v: '0x1', r: SIG_R, s: SIG_S, serializedTx: SIGNED_TX },
      });

      let result: unknown;
      const logs = await captureLogs(async () => {
        result = await adapter.evmSignTransaction('safe-7', 'safe-7', {
          path: EVM_PATH,
          chainId: 137,
          to: EVM_ADDRESS,
          value: '0x0',
          nonce: '0x5',
          gasLimit: '0x5208',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x3b9aca00',
          data: TX_DATA,
          useEmptyPassphrase: true,
        });
      });

      expect(result).toMatchObject({ success: true, payload: { serializedTx: SIGNED_TX } });
      const req = lineOf(logs, 'REQ', 'evmSignTransaction');
      const res = lineOf(logs, 'RES', 'evmSignTransaction');
      expect(req).not.toContain('"params":"[redacted]"');
      expect(req).toContain(`"path":"${EVM_PATH}"`);
      expect(req).toContain('"chainId":137');
      expect(req).toContain('"to":"0x1a2b…9f0e"');
      expect(req).toMatch(new RegExp(`"data":"<hex len=${TX_DATA.length} sha256=[0-9a-f]{16}>"`));
      expect(res).toContain(`"serializedTx":"<signedTx len=${SIGNED_TX.length}>"`);
      expect(res).toContain('"r":"<signature len=66>"');
      const text = logs.join('\n');
      expect(text).not.toContain(EVM_ADDRESS.slice(2, 14));
      expect(text).not.toContain(TX_DATA.slice(2, 40));
      expect(text).not.toContain(SIGNED_TX.slice(4, 40));
      expect(text).not.toContain(SIG_R.slice(2));
      expect(text).not.toContain(SIG_S.slice(2));
    });

    it('keeps a failed response readable as an error record', async () => {
      const { connector, adapter } = setup();
      (connector.call as CallMock)
        .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
        .mockRejectedValueOnce(trezorFailure('Failure_DataError', 'Invalid path m/1/2'));

      const logs = await captureLogs(() =>
        adapter.evmGetAddress('safe-7', 'safe-7', { path: 'm/1/2', useEmptyPassphrase: true })
      );

      const res = lineOf(logs, 'RES', 'evmGetAddress');
      expect(res).toContain('"success":false');
      expect(res).toContain('Invalid path m/1/2');
    });
  });

  it('maps Trezor response-only action cancel failures to UserRejected', async () => {
    const { connector, adapter } = setup();
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockRejectedValueOnce(trezorFailure('Failure_ActionCancelled', 'Cancelled'));

    const result = await adapter.evmSignTransaction('safe-7', 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      to: '0x2222222222222222222222222222222222222222',
      value: '0x0',
      nonce: '0x0',
      gasLimit: '0xea60',
      gasPrice: '0x04a817c800',
      chainId: 1,
      useEmptyPassphrase: true,
    });

    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.UserRejected,
        error: 'Cancelled',
        origin: 'device',
      },
    });
  });

  it.each([
    [
      'maps unsupported Trezor script type failures to MethodNotSupported',
      trezorFailure('Failure_ProcessError', 'Unsupported script type'),
      HardwareErrorCode.MethodNotSupported,
      'Unsupported script type',
      'host',
    ],
    [
      'maps Trezor forbidden key path failures to DevicePathForbidden',
      trezorFailure('Failure_DataError', 'Forbidden key path'),
      HardwareErrorCode.DevicePathForbidden,
      'Forbidden key path',
      'device',
    ],
    [
      'maps Trezor firmware errors to MethodNotSupported',
      trezorFailure('Failure_FirmwareError', 'Firmware error'),
      HardwareErrorCode.MethodNotSupported,
      'Firmware error',
      'host',
    ],
    [
      'maps Trezor unexpected-message failures to MethodNotSupported',
      trezorFailure('Failure_UnexpectedMessage', 'Unknown message', {
        code: 'Failure_UnexpectedMessage',
      }),
      HardwareErrorCode.MethodNotSupported,
      'Unknown message',
      'host',
    ],
    [
      'maps Trezor not-initialized failures to DeviceNotInitialized',
      trezorFailure('Failure_NotInitialized', 'Device is not initialized'),
      HardwareErrorCode.DeviceNotInitialized,
      'Device is not initialized',
      'device',
    ],
    [
      'maps Trezor busy failures to DeviceBusyInternal',
      trezorFailure('Failure_Busy', 'Device is busy'),
      HardwareErrorCode.DeviceBusyInternal,
      'Device is busy',
      'device',
    ],
  ])('%s', async (_title, failure, code, error, origin) => {
    const { connector, adapter } = setup();
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockRejectedValueOnce(failure);

    const result = await adapter.btcSignMessage('safe-7', 'safe-7', {
      path: "m/86'/0'/0'/0/0",
      coin: 'Bitcoin',
      message: 'hello',
      useEmptyPassphrase: true,
    });

    expect(result).toMatchObject({ success: false, payload: { code, error, origin } });
  });

  it('maps a device-enforced on-device passphrase failure to PassphraseAlwaysOnDevice', async () => {
    const alwaysOnDevice =
      'Providing passphrase in message is not allowed when PASSPHRASE_ALWAYS_ON_DEVICE is True.';
    const { connector, adapter } = setup();
    (connector.call as CallMock).mockRejectedValueOnce(
      trezorFailure('Failure_DataError', alwaysOnDevice)
    );

    const result = await adapter.btcSignMessage('safe-7', 'safe-7', {
      path: "m/86'/0'/0'/0/0",
      coin: 'Bitcoin',
      message: 'hello',
      useEmptyPassphrase: true,
    });

    expect(result).toEqual({
      success: false,
      payload: {
        code: HardwareErrorCode.PassphraseAlwaysOnDevice,
        error: alwaysOnDevice,
        recovery: { scope: 'unknown' },
      },
    });
  });

  it('maps Trezor PIN mismatch failures to PinMismatch', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockRejectedValueOnce(
      trezorFailure('Failure_PinMismatch', 'PIN mismatch')
    );

    const result = await adapter.changePin('safe-7', { remove: false });

    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.PinMismatch,
        error: 'PIN mismatch',
        origin: 'device',
      },
    });
  });

  it('returns DeviceNotFound without reconnect UI when target Trezor is unavailable', async () => {
    const { connector, adapter } = setup();
    const deviceNotFoundError = Object.assign(new Error('Trezor device not found'), {
      code: HardwareErrorCode.DeviceNotFound,
    });
    (connector.connect as ConnectMock).mockRejectedValue(deviceNotFoundError);
    const requests: unknown[] = [];
    adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, event => {
      requests.push(event);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
        payload: { confirmed: true },
      });
    });

    await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.DeviceNotFound,
        error: 'Trezor device not found',
        origin: 'transport',
      },
    });

    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });

  it('does not wait for reconnect UI when a chain call cannot find the Trezor', async () => {
    const { connector, adapter } = setup();
    const deviceNotFoundError = Object.assign(new Error('Trezor device not found'), {
      code: HardwareErrorCode.DeviceNotFound,
    });
    (connector.connect as ConnectMock).mockRejectedValue(deviceNotFoundError);
    try {
      const requests: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, event => {
        requests.push(event);
      });

      const result = await adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);

      expect(result).toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.DeviceNotFound,
          error: 'Trezor device not found',
          origin: 'transport',
        },
      });
      expect(requests).toEqual([]);
      expect(connector.connect).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.dispose();
    }
  });

  it('getFeatures uses active connector session', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockResolvedValueOnce({ device_id: 'trezor-1' });

    await expect(adapter.getFeatures('safe-7')).resolves.toEqual({
      success: true,
      payload: { device_id: 'trezor-1' },
    });
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'getFeatures', {});
  });

  it.each([
    ['usb', 'New label'],
    ['ble', ''],
  ] as const)(
    'refreshes the label on a warm %s session only when requested',
    async (transport, label) => {
      const { connector, adapter } = setup({ ...createConnector(), connectionType: transport });
      (connector.connect as ConnectMock).mockResolvedValueOnce(
        trezorSession('safe-7-session', { connectionType: transport })
      );
      const operationId = await connectOperation(adapter);
      const call = connector.call as CallMock;
      const options = {
        operationId,
        expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' } as const,
      };
      const features = { device_id: 'safe-7', label };
      call
        .mockResolvedValueOnce({ device_id: 'safe-7', label: 'Cached label' })
        .mockResolvedValueOnce({ id: 1, features })
        .mockResolvedValueOnce(features);

      await expect(adapter.getFeatures(operationId, options)).resolves.toEqual({
        success: true,
        payload: { device_id: 'safe-7', label: 'Cached label' },
      });
      await expect(
        adapter.getFeatures(operationId, { ...options, refresh: true })
      ).resolves.toEqual({
        success: true,
        payload: { device_id: 'safe-7', label },
      });
      expect(call.mock.calls).toEqual([
        ['safe-7-session', 'getFeatures', {}],
        ['safe-7-session', '__readFeatures', { expectedDeviceId: 'safe-7', refresh: true }],
        ['safe-7-session', '__acceptFeatures', 1],
      ]);
      expect(connector.connect).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['usb', 'ble'] as const)(
    'uses freshly initialized features for a cold %s name read',
    async transport => {
      const { connector, adapter } = setup({ ...createConnector(), connectionType: transport });
      const session = trezorSession('safe-7-session', { connectionType: transport });
      (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([session.deviceInfo]);
      (connector.connect as ConnectMock).mockResolvedValueOnce(session);
      const features = { device_id: 'safe-7', label: 'Initialized label' };
      (connector.call as CallMock)
        .mockResolvedValueOnce({ id: 1, features })
        .mockResolvedValueOnce(features);

      await expect(
        adapter.getFeatures('', {
          refresh: true,
          expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
          knownConnections: [{ transport, connectId: 'safe-7' }],
          supportedTransports: [transport],
          allowDeviceSelection: false,
        })
      ).resolves.toMatchObject({ success: true, payload: { label: 'Initialized label' } });
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect((connector.call as CallMock).mock.calls).toEqual([
        ['safe-7-session', '__readFeatures', { expectedDeviceId: 'safe-7', refresh: false }],
        ['safe-7-session', '__acceptFeatures', 1],
      ]);
    }
  );

  it('does not refresh features when the expected Trezor is unavailable', async () => {
    const { connector, adapter } = setup({ ...createConnector(), connectionType: 'usb' });
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([]);

    await expect(
      adapter.getFeatures('', {
        refresh: true,
        expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
        supportedTransports: ['usb'],
        allowDeviceSelection: false,
      })
    ).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('returns the original refresh failure without falling back or retrying', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockRejectedValueOnce(
      Object.assign(new Error('USB read timed out'), { code: HardwareErrorCode.OperationTimeout })
    );

    await expect(adapter.getFeatures('safe-7', { refresh: true })).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.OperationTimeout, error: 'USB read timed out' },
    });
    expect(connector.call).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('continues a targeted USB discovery after rejecting another Trezor', async () => {
    const connector = createSeriallessUsbConnector();
    const adapter = new TrezorAdapter(connector);
    const wrongLink = 'trezor-webusb-1209-53c1-0';
    const expectedLink = 'trezor-webusb-1209-53c1-1';
    const expected = 'expected-device-id';
    const connect = connector.connect as ConnectMock;
    connect.mockImplementationOnce(async (_link, options) => {
      assertTrezorDeviceIdentity(options?.trezorExpectedDeviceId ?? '', 'different');
      throw new Error('Unexpected identity match');
    });
    const features = { device_id: expected, label: 'Expected' };
    (connector.call as CallMock)
      .mockResolvedValueOnce({ id: 1, features })
      .mockResolvedValueOnce(features);
    try {
      await expect(
        adapter.getFeatures('', {
          refresh: true,
          expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: expected },
          knownConnections: [],
          supportedTransports: ['usb'],
          allowDeviceSelection: false,
        })
      ).resolves.toEqual({ success: true, payload: features });
      expect(connect.mock.calls.map(([link]) => link)).toEqual([wrongLink, expectedLink]);
    } finally {
      await adapter.dispose();
    }
  });

  it('refreshes a warm session when AbortSignal only implements its basic methods', async () => {
    const { connector, adapter } = setup();
    const original = globalThis.AbortController;
    globalThis.AbortController = class extends original {
      constructor() {
        super();
        Object.defineProperty(this.signal, 'throwIfAborted', { value: undefined });
      }
    };
    try {
      const operationId = await connectOperation(adapter);
      const features = { device_id: 'safe-7', label: 'Updated' };
      (connector.call as CallMock)
        .mockResolvedValueOnce({ id: 1, features })
        .mockResolvedValueOnce(features);
      await expect(
        adapter.getFeatures(operationId, {
          refresh: true,
          expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
        })
      ).resolves.toEqual({ success: true, payload: features });
    } finally {
      globalThis.AbortController = original;
      await adapter.dispose();
    }
  });

  it('preserves abort reason on RN 0.73.7 AbortController (no signal.reason) for signing disconnect and cancel', async () => {
    const OriginalAbortController = globalThis.AbortController;
    // Mirror RN 0.73.7 abort-controller@3.0.0: abort() takes 0 args and signal lacks `reason`.
    globalThis.AbortController = class Rn073AbortController {
      readonly signal: AbortSignal;

      private readonly listeners = new Set<() => void>();

      constructor() {
        const { listeners } = this;
        this.signal = {
          aborted: false,
          addEventListener(_type: string, fn: () => void) {
            listeners.add(fn);
          },
          removeEventListener(_type: string, fn: () => void) {
            listeners.delete(fn);
          },
        } as unknown as AbortSignal;
      }

      abort(): void {
        if (this.signal.aborted) return;
        (this.signal as { aborted: boolean }).aborted = true;
        for (const fn of [...this.listeners]) fn();
        this.listeners.clear();
      }
    } as unknown as typeof AbortController;

    const { connector, adapter } = setup();
    try {
      // 1. Signing disconnect preserves ambiguous outcome warning (operationMayHaveCompleted).
      const operationId = await connectOperation(adapter);
      const pendingSign = deferNext<unknown>();
      (connector.call as CallMock)
        .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 's1' })
        .mockImplementationOnce(pendingSign.next);
      const signing = adapter.evmSignMessage(operationId, 'safe-7', {
        path: EVM_PATH,
        message: 'hi',
        operationId,
        useEmptyPassphrase: true,
      });
      await pendingSign.started;
      const disconnecting = adapter.disconnectTransport('ble');
      await expect(signing).resolves.toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.OperationEnded,
          recovery: { scope: 'unknown' },
          params: { operationId, reason: 'disconnect', operationMayHaveCompleted: true },
        },
      });
      pendingSign.resolve({ signature: 'late' });
      await disconnecting;

      // 2. adapter.cancel() preserves UserAborted instead of UnknownError/TypeError.
      const pendingCall = deferNext<unknown>();
      (connector.call as CallMock).mockImplementationOnce(pendingCall.next);
      const op2 = await connectOperation(adapter);
      const calling = adapter.getFeatures(op2, { refresh: true });
      await pendingCall.started;
      adapter.cancel(op2);
      await expect(calling).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });
      pendingCall.resolve({});
    } finally {
      globalThis.AbortController = OriginalAbortController;
      await adapter.dispose();
    }
  });

  it('cancels a direct BLE-only connection without requiring discovery first', async () => {
    const { connector, adapter } = setup();
    const handshake = deferNext<Awaited<ReturnType<IConnector['connect']>>>();
    (connector.connect as ConnectMock).mockImplementationOnce(handshake.next);
    const connecting = adapter.connectDevice('safe-7');
    await handshake.started;
    try {
      await adapter.disconnectTransport('ble');
      expect(connector.cancel).toHaveBeenCalledWith('safe-7');
      handshake.resolve(trezorSession());
      await expect(connecting).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
      expect(connector.searchDevices).not.toHaveBeenCalled();
    } finally {
      handshake.resolve(trezorSession());
      await adapter.dispose();
    }
  });

  it('rejects a refreshed label carrying a different device identity', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    (connector.call as CallMock).mockResolvedValueOnce({
      id: 1,
      features: { device_id: 'other-device', label: 'Another label' },
    });

    await expect(
      adapter.getFeatures(operationId, {
        refresh: true,
        expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      })
    ).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceMismatch },
    });
    expect(connector.call).toHaveBeenCalledTimes(1);
  });

  it('discards a refreshed label received after its connection ended', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    const lateReply = deferNext<{ id: number; features: { device_id: string; label: string } }>();
    (connector.call as CallMock).mockImplementationOnce(lateReply.next);

    const result = adapter.getFeatures(operationId, {
      refresh: true,
      expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
    });
    await lateReply.started;
    const disconnected = (connector.on as jest.Mock).mock.calls.find(
      ([event]) => event === 'device-disconnect'
    )?.[1];
    disconnected({ connectId: 'safe-7' });
    lateReply.resolve({ id: 1, features: { device_id: 'safe-7', label: 'Late label' } });

    await expect(result).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.OperationEnded, params: { reason: 'disconnect' } },
    });
    expect(connector.call).toHaveBeenCalledTimes(1);
  });

  it('maps Trezor THP locked-after-PIN-cancel failure to PinCancelled', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockRejectedValueOnce(
      Object.assign(new Error('Trezor device still locked after PIN attempt'), {
        code: 'Device_InitializeFailed',
      })
    );

    await expect(adapter.getFeatures('safe-7')).resolves.toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.PinCancelled,
        error: 'Trezor device still locked after PIN attempt',
        origin: 'host',
      },
    });
  });

  it('delegates Trezor device settings through dedicated management methods', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ message: 'Success' })
      .mockResolvedValueOnce({ message: 'Success' })
      .mockResolvedValueOnce({ message: 'Success' })
      .mockResolvedValueOnce({ message: 'Success' });

    await expect(
      adapter.deviceSettings('safe-7', {
        use_passphrase: false,
        haptic_feedback: true,
      })
    ).resolves.toEqual({
      success: true,
      payload: { message: 'Success' },
    });
    await adapter.setBrightness('safe-7', { value: 128 });
    await adapter.changePin('safe-7', { remove: true });
    await adapter.wipeDevice('safe-7');

    expect(connector.call).toHaveBeenNthCalledWith(1, 'safe-7-session', 'deviceSettings', {
      use_passphrase: false,
      haptic_feedback: true,
    });
    expect(connector.call).toHaveBeenNthCalledWith(2, 'safe-7-session', 'setBrightness', {
      value: 128,
    });
    expect(connector.call).toHaveBeenNthCalledWith(3, 'safe-7-session', 'changePin', {
      remove: true,
    });
    expect(connector.call).toHaveBeenNthCalledWith(4, 'safe-7-session', 'wipeDevice', {});
  });

  it('rejects a device-manager mutation on a different physical Trezor', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    jest.clearAllMocks();

    const result = await adapter.changePin(
      'safe-7',
      { remove: false },
      {
        expectedDeviceIdentity: {
          vendor: 'trezor',
          type: 'deviceId',
          value: 'expected-device-id',
        },
      }
    );

    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.DeviceMismatch,
        params: { expected: 'expected-device-id', actual: 'safe-7' },
      },
    });
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('does not reconnect or replay a device-manager mutation after disconnect', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockRejectedValueOnce(
      Object.assign(new Error('Trezor BLE device disconnected'), {
        code: HardwareErrorCode.DeviceDisconnected,
      })
    );
    (connector.connect as ConnectMock).mockResolvedValueOnce(
      trezorSession('safe-5-session', { model: 'T3T1', deviceId: 'safe-5' })
    );

    const result = await adapter.wipeDevice('safe-7', {
      expectedDeviceIdentity: {
        vendor: 'trezor',
        type: 'deviceId',
        value: 'safe-7',
      },
    });

    expect(result).toMatchObject({
      success: false,
      payload: {
        code: HardwareErrorCode.DeviceDisconnected,
        recovery: { scope: 'unknown' },
        params: {
          operationMayHaveCompleted: true,
          method: 'wipeDevice',
        },
      },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.call).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-Trezor identity before a device-manager operation', async () => {
    const { connector, adapter } = setup();

    const result = await adapter.wipeDevice('safe-7', {
      expectedDeviceIdentity: {
        vendor: 'keystone',
        type: 'walletId',
        value: 'wallet-id',
      },
    });

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.InvalidParams },
    });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('forwards Trezor features events from connector', () => {
    const connector = createConnector();
    const handlers = new Map<string, (data: unknown) => void>();
    (connector.on as jest.Mock).mockImplementation(
      (event: string, handler: (data: unknown) => void) => {
        handlers.set(event, handler);
      }
    );
    const adapter = new TrezorAdapter(connector);
    const onSupportFeatures = jest.fn();
    adapter.on(DEVICE.FEATURES, onSupportFeatures);

    handlers.get(DEVICE.FEATURES)?.({
      device: {
        connectId: 'safe-7',
        deviceId: 'trezor-device-id',
        name: 'Trezor Safe 7',
        model: 'T3W1',
        features: {
          device_id: 'trezor-device-id',
          model: 'Safe 7',
          internal_model: 'T3W1',
        },
      },
    });

    expect(onSupportFeatures).toHaveBeenCalledWith({
      type: DEVICE.FEATURES,
      device: expect.objectContaining({
        connectId: 'safe-7',
        deviceId: 'trezor-device-id',
        features: expect.objectContaining({
          device_id: 'trezor-device-id',
          internal_model: 'T3W1',
        }),
      }),
      payload: {
        device: expect.objectContaining({
          connectId: 'safe-7',
          deviceId: 'trezor-device-id',
          features: expect.objectContaining({
            device_id: 'trezor-device-id',
            internal_model: 'T3W1',
          }),
        }),
      },
    });
  });

  it('does not expose THP pairing credentials through a public read API', () => {
    const { adapter } = setup();

    expect(
      (adapter as unknown as { getPersistableDeviceState?: unknown }).getPersistableDeviceState
    ).toBeUndefined();
  });

  it('evmGetAddress delegates to active connector session', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({
        protocol: 'thp',
        thpSessionId: 'session-empty',
      })
      .mockResolvedValueOnce({
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      });

    await expect(adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS)).resolves.toEqual({
      success: true,
      payload: {
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      },
    });
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'evmGetAddress', {
      path: "m/44'/60'/0'/0/0",
      showOnDevice: false,
    });
  });

  it('concurrent first calls share a single connect promise', async () => {
    const { connector, adapter } = setup();
    let resolveConnect: (value: Awaited<ReturnType<IConnector['connect']>>) => void = () =>
      undefined;
    (connector.connect as ConnectMock).mockReturnValueOnce(
      new Promise(resolve => {
        resolveConnect = resolve;
      })
    );

    const first = adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);
    const second = adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);

    // DeviceJobQueue defers the job to a microtask — drain so the first job
    // actually reaches connector.connect() before we assert.
    await new Promise(resolve => setImmediate(resolve));

    // Both calls should be waiting on the same in-flight connect (queue
    // serializes them; only the first reached _ensureSession).
    expect(connector.connect).toHaveBeenCalledTimes(1);

    resolveConnect(trezorSession());

    await Promise.all([first, second]);
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('dispose unregisters connector listeners so stale events do not reach the emitter', async () => {
    const connector = createConnector();
    const handlers = new Map<string, Set<(data: unknown) => void>>();
    (connector.on as jest.Mock).mockImplementation(
      (event: string, handler: (data: unknown) => void) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)!.add(handler);
      }
    );
    (connector.off as jest.Mock).mockImplementation(
      (event: string, handler: (data: unknown) => void) => {
        handlers.get(event)?.delete(handler);
      }
    );
    const adapter = new TrezorAdapter(connector);

    const disconnectEvents = jest.fn();
    adapter.on(DEVICE.DISCONNECT, disconnectEvents);

    // Sanity: before dispose, connector events reach the adapter emitter.
    handlers.get('device-disconnect')?.forEach(h => h({ connectId: 'safe-7' }));
    expect(disconnectEvents).toHaveBeenCalledTimes(1);

    await adapter.dispose();

    // After dispose, all four connector listeners should be unregistered.
    expect(handlers.get('device-connect')?.size ?? 0).toBe(0);
    expect(handlers.get('device-disconnect')?.size ?? 0).toBe(0);
    expect(handlers.get('ui-request')?.size ?? 0).toBe(0);
    expect(handlers.get('ui-event')?.size ?? 0).toBe(0);
  });

  it.each([false, true])(
    'waits for a cancelled raw connector call before dispose resets the connector (refresh: %s)',
    async refresh => {
      const { connector, adapter } = setup();
      const operationId = await connectOperation(adapter);
      const resolveRawCall = holdNextCall(connector);
      jest.clearAllMocks();

      const pending = adapter.getFeatures(operationId, {
        refresh,
        operationId,
        expectedDeviceIdentity: {
          vendor: 'trezor',
          type: 'deviceId',
          value: 'safe-7',
        },
      });
      await new Promise(resolve => setImmediate(resolve));
      adapter.cancel(operationId);
      await expect(pending).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });

      const disposing = adapter.dispose();
      await new Promise(resolve => setImmediate(resolve));
      expect(connector.disconnect).not.toHaveBeenCalled();
      expect(connector.reset).not.toHaveBeenCalled();

      resolveRawCall({ label: 'late result' });
      await disposing;
      expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
      expect(connector.reset).toHaveBeenCalledTimes(1);
    }
  );

  it('cancelling an idle connection does not broadcast a connector UI cancellation', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    adapter.cancel('safe-7');

    expect(connector.uiResponse).not.toHaveBeenCalled();
    expect(connector.cancel).toHaveBeenCalledWith('safe-7-session');
  });

  it('cancel without connectId broadcasts CANCEL and cancels all sessions', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    adapter.cancel();

    expect(connector.uiResponse).toHaveBeenCalledWith({ type: UI_RESPONSE.CANCEL });
    expect(connector.cancel).toHaveBeenCalledWith('safe-7-session');
  });

  it('refuses to put a cancelled command on the wire', async () => {
    const { connector, adapter } = setup();
    // No REQUEST_SAVE_DEVICE_BINDING listener, so the binding declines and
    // emits its terminal status synchronously. A host that cancels from that
    // handler is the window where an aborted signal must reach the business call.
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, event => {
      if (event.payload.status === 'failed') adapter.cancel();
    });
    selectDevice(adapter);
    (connector.call as CallMock).mockResolvedValue({ protocol: 'v1' });

    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect((connector.call as CallMock).mock.calls.map(([, method]) => method)).not.toContain(
      'evmGetAddress'
    );
    await adapter.dispose();
  });

  it('reports a terminal binding status when the device record disappears first', async () => {
    const connector = createConnector();
    const handlers = new Map<string, Set<(data: unknown) => void>>();
    (connector.on as jest.Mock).mockImplementation(
      (event: string, handler: (data: unknown) => void) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)!.add(handler);
      }
    );
    const adapter = new TrezorAdapter(connector);
    const save = acknowledgeBindings(adapter);
    const status = jest.fn();
    adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
    selectDevice(adapter);
    // The link drops while the wallet session is created, so the device row is
    // gone by the time the binding would be verified. The call itself still
    // completes on the session it already holds.
    (connector.call as CallMock).mockImplementation(async (_session, method) => {
      if (method === '__thpCreateSession') {
        handlers.get('device-disconnect')?.forEach(handler => handler({ connectId: 'safe-7' }));
        return { protocol: 'v1' };
      }
      return { address: 'verified-address' };
    });

    const result = await adapter.evmGetAddress('', 'safe-7', {
      ...EVM_PARAMS,
      knownConnections: [],
    });

    expect(result.success).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(status).toHaveBeenLastCalledWith({
      type: UI_REQUEST.DEVICE_BINDING_STATUS,
      payload: { selectionRequestId: expect.any(String), status: 'cancelled' },
    });
    await adapter.dispose();
  });

  it('getChainFingerprint returns features.device_id (chain-agnostic)', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockResolvedValueOnce({
      device_id: 'trezor-device-uuid-abc',
      vendor: 'trezor.io',
    });

    await expect(
      adapter.getChainFingerprint('safe-7', 'caller-supplied-id', 'evm')
    ).resolves.toEqual({
      success: true,
      payload: 'trezor-device-uuid-abc',
    });
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'getFeatures', {});
  });

  it('getChainFingerprint fails clearly when features lack device_id', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockResolvedValueOnce({ vendor: 'trezor.io' });

    const result = await adapter.getChainFingerprint('safe-7', 'caller-id', 'evm');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.error).toMatch(/device_id/);
      expect(result.payload.code).toBe(HardwareErrorCode.UnknownError);
    }
  });

  it('allNetworkGetAddress ends the bundle at a wrong PIN instead of prompting for the next chain', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty-1' })
      .mockRejectedValueOnce(
        Object.assign(new Error('PIN invalid'), { code: HardwareErrorCode.PinInvalid })
      );

    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        { network: 'eth', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0" },
        { network: 'btc', methodName: 'btcGetPublicKey', path: "m/44'/0'/0'" },
      ],
    });

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.PinInvalid },
    });
    expect(
      (connector.call as CallMock).mock.calls.filter(([, method]) => method === 'btcGetPublicKey')
    ).toHaveLength(0);
  });

  it('allNetworkGetAddress returns per-item results with features.device_id fingerprint', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty-1' })
      .mockResolvedValueOnce({
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      })
      .mockResolvedValueOnce({ device_id: 'trezor-device-uuid-abc' })
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty-2' })
      .mockResolvedValueOnce({
        xpub: 'xpub...',
        publicKey: '02abcd',
        fingerprint: 123,
        chainCode: '00',
        depth: 3,
        path: "m/44'/0'/0'",
      });

    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        ETH_ITEM,
        {
          network: 'btc',
          methodName: 'btcGetPublicKey',
          path: "m/44'/0'/0'",
          showOnDevice: false,
        },
        {
          network: 'bad',
          methodName: 'unsupportedMethod',
          path: "m/44'/0'/0'",
        } as never,
      ],
    });

    expect(result).toEqual({
      success: true,
      payload: [
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
          success: true,
          payload: {
            address: '0x1234567890123456789012345678901234567890',
            path: "m/44'/60'/0'/0/0",
            deviceIdentity: {
              vendor: 'trezor',
              type: 'deviceId',
              value: 'trezor-device-uuid-abc',
            },
            chainFingerprint: 'trezor-device-uuid-abc',
            chainFingerprintChain: 'evm',
          },
        },
        {
          network: 'btc',
          methodName: 'btcGetPublicKey',
          path: "m/44'/0'/0'",
          showOnDevice: false,
          coin: 'Bitcoin',
          success: true,
          payload: {
            xpub: 'xpub...',
            publicKey: '02abcd',
            fingerprint: 123,
            chainCode: '00',
            depth: 3,
            path: "m/44'/0'/0'",
            deviceIdentity: {
              vendor: 'trezor',
              type: 'deviceId',
              value: 'trezor-device-uuid-abc',
            },
            chainFingerprint: 'trezor-device-uuid-abc',
            chainFingerprintChain: 'btc',
          },
        },
        {
          network: 'bad',
          methodName: 'unsupportedMethod',
          path: "m/44'/0'/0'",
          success: false,
          payload: {
            code: HardwareErrorCode.InvalidParams,
            error: 'Unsupported allNetwork method: unsupportedMethod',
          },
        },
      ],
    });
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'getFeatures', {});
  });

  it('allNetworkGetAddress stops the bundle when cancel lands between two items', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    const methodsSent = mockBundleCalls(connector);
    const addressMethodsSent = () =>
      methodsSent.filter(method => method.toLowerCase().includes('getaddress'));

    // Each item is its own queue job, so the cancel lands with no job to abort.
    let cancelled = false;
    afterEachQueuedJob(adapter, () => {
      if (cancelled || addressMethodsSent().length !== 1) return;
      cancelled = true;
      expect(jobQueueOf(adapter).getActiveJob()).toBeNull();
      adapter.cancel('safe-7');
    });

    const result = await adapter.allNetworkGetAddress('safe-7', 'trezor-device-uuid-abc', {
      useEmptyPassphrase: true,
      bundle: THREE_CHAIN_BUNDLE,
    });

    expect(cancelled).toBe(true);
    expect(addressMethodsSent()).toEqual(['evmGetAddress']);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
    }
  });

  it('allNetworkGetAddress stops the bundle when cancel lands while a chain is running', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    // Cancel while the last chain's job is active, not in a queue gap.
    const methodsSent = mockBundleCalls(connector, method => {
      if (method === 'tronGetAddress') adapter.cancel('safe-7');
    });

    const result = await adapter.allNetworkGetAddress('safe-7', 'trezor-device-uuid-abc', {
      useEmptyPassphrase: true,
      bundle: THREE_CHAIN_BUNDLE,
    });

    expect(methodsSent).toContain('tronGetAddress');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
    }
  });

  it('allNetworkGetAddress reports a cancel that lands before the last item attaches identity', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    const methodsSent = mockBundleCalls(connector);

    // With no deviceId, identity is fetched in a later job; cancel lands in the gap before it.
    let cancelled = false;
    afterEachQueuedJob(adapter, () => {
      if (cancelled) return;
      cancelled = true;
      adapter.cancel('safe-7');
    });

    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [ETH_ITEM],
    });

    expect(cancelled).toBe(true);
    expect(methodsSent).not.toContain('getFeatures');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
    }
  });

  it('cancel() with nothing running still ends the queued job and an open scope', async () => {
    const { adapter } = setup();
    const queue = jobQueueOf(adapter);
    const scope = queue.createCancelScope('safe-7');

    let queuedRan = false;
    const queuedOutcome = queue
      .enqueue('safe-7', async () => {
        queuedRan = true;
      })
      .catch((error: unknown) => error);

    // The queue starts a job a microtask later, so nothing is active yet and
    // cancel() has no job id to route by, it takes its untargeted path.
    expect(queue.getActiveJob()).toBeNull();
    adapter.cancel();

    expect(scope.signal.aborted).toBe(true);
    await expect(queuedOutcome).resolves.toMatchObject({
      code: HardwareErrorCode.UserAborted,
    });
    expect(queuedRan).toBe(false);
    scope.release();
  });

  it('cancel() ends the active job, the job queued behind it and an open scope', async () => {
    const { adapter } = setup();
    const queue = jobQueueOf(adapter);
    const scope = queue.createCancelScope('safe-7');

    let activeSignal: AbortSignal | undefined;
    let releaseActive = (): void => undefined;
    const activeStarted = new Promise<void>(resolveStarted => {
      void queue
        .enqueue('safe-7', async signal => {
          activeSignal = signal;
          resolveStarted();
          await new Promise<void>(resolveJob => {
            releaseActive = resolveJob;
          });
        })
        .catch(() => undefined);
    });
    await activeStarted;

    let queuedRan = false;
    const queuedOutcome = queue
      .enqueue('safe-7', async () => {
        queuedRan = true;
      })
      .catch((error: unknown) => error);

    adapter.cancel();

    expect(activeSignal?.aborted).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    releaseActive();
    await expect(queuedOutcome).resolves.toMatchObject({
      code: HardwareErrorCode.UserAborted,
    });
    expect(queuedRan).toBe(false);
    scope.release();
  });

  it('cancel() leaves no trace when the named operation has already ended', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    await adapter.releaseOperation(operationId);

    const queue = jobQueueOf(adapter);
    const scope = queue.createCancelScope('safe-7');
    const uiRegistry = (adapter as unknown as { _uiRegistry: { cancel: () => void } })._uiRegistry;
    const uiRegistryCancel = jest.spyOn(uiRegistry, 'cancel');
    (connector.uiResponse as jest.Mock).mockClear();

    // Naming a finished operation cancels nothing: not an unrelated job on the
    // same device, and not whatever UI request someone else is waiting on.
    adapter.cancel(operationId);

    expect(scope.signal.aborted).toBe(false);
    expect(uiRegistryCancel).not.toHaveBeenCalled();
    expect(connector.uiResponse).not.toHaveBeenCalled();
    scope.release();
  });

  it('allNetworkGetAddress opens its cancel scope under the key its items queue under', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    mockBundleCalls(connector);

    const queue = jobQueueOf(adapter);
    const enqueue = jest.spyOn(queue, 'enqueue');
    const createCancelScope = jest.spyOn(queue, 'createCancelScope');

    const result = await adapter.allNetworkGetAddress('safe-7', 'trezor-device-uuid-abc', {
      useEmptyPassphrase: true,
      bundle: [ETH_ITEM],
    });

    expect(result.success).toBe(true);
    const expectedKey = trezorQueueKey({ connectId: 'safe-7' });
    expect(createCancelScope).toHaveBeenCalledWith(expectedKey);
    expect(enqueue).toHaveBeenCalled();
    for (const call of enqueue.mock.calls) {
      expect(call[0]).toBe(expectedKey);
    }
  });

  it('derives the same queue key for an operation, a connectId and neither', () => {
    expect(trezorQueueKey({ operationId: 'op-1', connectId: 'safe-7' })).toBe('op-1');
    expect(trezorQueueKey({ connectId: 'safe-7' })).toBe('safe-7');
    expect(trezorQueueKey({})).toBe('');
  });

  it('allNetworkGetAddress aborts the single-chain bundle on DevicePathForbidden without extra round-trips', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockRejectedValueOnce(trezorFailure('Failure_DataError', 'Forbidden key path'));

    const callsBefore = (connector.call as CallMock).mock.calls.length;
    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        ETH_ITEM,
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/1",
          showOnDevice: false,
        },
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/2",
          showOnDevice: false,
        },
      ],
    });

    // First item's forbidden path aborts the whole single-chain bundle.
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.DevicePathForbidden);
    }
    // Only the first item hit the device (THP session + the rejecting call);
    // items 2 and 3 were never requested.
    const callsAfter = (connector.call as CallMock).mock.calls.length;
    expect(callsAfter - callsBefore).toBe(2);
  });

  it('allNetworkGetAddress aborts every bundle on PassphraseAlwaysOnDevice', async () => {
    const alwaysOnDevice =
      'Providing passphrase in message is not allowed when PASSPHRASE_ALWAYS_ON_DEVICE is True.';
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockRejectedValueOnce(trezorFailure('Failure_DataError', alwaysOnDevice));

    const callsBefore = (connector.call as CallMock).mock.calls.length;
    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        ETH_ITEM,
        {
          network: 'sol',
          methodName: 'solGetAddress',
          path: "m/44'/501'/0'/0'",
          showOnDevice: false,
        },
      ],
    });

    expect(result).toEqual({
      success: false,
      payload: {
        code: HardwareErrorCode.PassphraseAlwaysOnDevice,
        error: alwaysOnDevice,
        recovery: { scope: 'unknown' },
      },
    });
    expect(ORPHAN_ELIGIBLE_ERROR_CODES).toContain(HardwareErrorCode.PassphraseAlwaysOnDevice);
    const callsAfter = (connector.call as CallMock).mock.calls.length;
    expect(callsAfter - callsBefore).toBe(2);
  });

  it('allNetworkGetAddress keeps a mixed-network bundle alive past DevicePathForbidden', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockImplementation((_session, method) => {
      if (method === 'evmGetAddress') {
        return Promise.reject(trezorFailure('Failure_DataError', 'Forbidden key path'));
      }
      if (method === 'solGetAddress') {
        return Promise.resolve({ address: 'sol-address', path: "m/44'/501'/0'/0'" });
      }
      if (method === 'getFeatures') {
        return Promise.resolve({ device_id: 'trezor-device-uuid-abc' });
      }
      return Promise.resolve({ protocol: 'thp', thpSessionId: 'session-empty' });
    });

    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        ETH_ITEM,
        {
          network: 'sol',
          methodName: 'solGetAddress',
          path: "m/44'/501'/0'/0'",
          showOnDevice: false,
        },
      ],
    });

    // Mixed bundle: the forbidden eth path fails per-item, sol still derives.
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.payload[0]).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DevicePathForbidden },
      });
      expect(result.payload[1]).toMatchObject({
        success: true,
        payload: { address: 'sol-address' },
      });
    }
    const solRequested = (connector.call as CallMock).mock.calls.some(
      call => call[1] === 'solGetAddress'
    );
    expect(solRequested).toBe(true);
  });

  it('allNetworkGetAddress verifies Trezor device_id without the chain fingerprint shim', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (adapter as unknown as { getChainFingerprint?: unknown }).getChainFingerprint = undefined;
    (connector.call as CallMock)
      .mockResolvedValueOnce({ device_id: 'trezor-device-uuid-abc' })
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty' })
      .mockResolvedValueOnce({
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      });

    const result = await adapter.allNetworkGetAddress('safe-7', 'trezor-device-uuid-abc', {
      useEmptyPassphrase: true,
      bundle: [ETH_ITEM],
    });

    expect(result).toEqual({
      success: true,
      payload: [
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
          success: true,
          payload: {
            address: '0x1234567890123456789012345678901234567890',
            path: "m/44'/60'/0'/0/0",
            deviceIdentity: {
              vendor: 'trezor',
              type: 'deviceId',
              value: 'trezor-device-uuid-abc',
            },
            chainFingerprint: 'trezor-device-uuid-abc',
            chainFingerprintChain: 'evm',
          },
        },
      ],
    });
    expect(connector.call).toHaveBeenNthCalledWith(1, 'safe-7-session', 'getFeatures', {});
    expect(connector.call).toHaveBeenNthCalledWith(2, 'safe-7-session', '__thpCreateSession', {
      passphraseMode: 'empty',
    });
    expect(connector.call).toHaveBeenNthCalledWith(3, 'safe-7-session', 'evmGetAddress', ETH_ITEM);
  });

  it('allNetworkGetAddress adds Trezor BTC coin params from network', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty-1' })
      .mockResolvedValueOnce({
        address: 'ltc-address',
        path: "m/84'/2'/0'/0/0",
      })
      .mockResolvedValueOnce({ device_id: 'trezor-device-uuid-abc' })
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-empty-2' })
      .mockResolvedValueOnce({
        xpub: 'doge-xpub',
        publicKey: '02abcd',
        fingerprint: 123,
        chainCode: '00',
        depth: 3,
        path: "m/44'/3'/0'",
      });

    await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [
        {
          network: 'ltc',
          methodName: 'btcGetAddress',
          path: "m/84'/2'/0'/0/0",
          showOnDevice: false,
        },
        {
          network: 'doge',
          methodName: 'btcGetPublicKey',
          path: "m/44'/3'/0'",
          showOnDevice: false,
        },
      ],
    });

    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'btcGetAddress', {
      network: 'ltc',
      methodName: 'btcGetAddress',
      path: "m/84'/2'/0'/0/0",
      showOnDevice: false,
      coin: 'Litecoin',
    });
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'btcGetPublicKey', {
      network: 'doge',
      methodName: 'btcGetPublicKey',
      path: "m/44'/3'/0'",
      showOnDevice: false,
      coin: 'Dogecoin',
    });
  });

  it('allNetworkGetAddress applies request-level passphrase params without leaking them to item calls', async () => {
    const { connector, adapter } = setup();
    const logs: string[] = [];
    const unsubscribe = onSdkEvent(event => {
      if (event.type === 'log') {
        logs.push(event.message);
      }
    });
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'session-hidden' })
      .mockResolvedValueOnce({ publicKey: 'aabbccdd' })
      .mockResolvedValueOnce({
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      })
      .mockResolvedValueOnce({ device_id: 'trezor-device-uuid-abc' });

    try {
      const result = await adapter.allNetworkGetAddress('safe-7', '', {
        passphraseState: 'aabbccdd',
        useEmptyPassphrase: false,
        bundle: [ETH_ITEM],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload[0]).not.toHaveProperty('passphraseState');
        expect(result.payload[0]).not.toHaveProperty('useEmptyPassphrase');
      }
      expect(logs.some(log => log.includes('"passphraseState":"<redacted len=8>"'))).toBe(true);
      expect(logs.some(log => log.includes('aabbccdd'))).toBe(false);
    } finally {
      unsubscribe();
    }
    expect(connector.call).toHaveBeenNthCalledWith(1, 'safe-7-session', '__thpCreateSession', {
      passphraseMode: 'prompt',
    });
    expect(connector.call).toHaveBeenNthCalledWith(2, 'safe-7-session', 'btcGetPublicKey', {
      path: "m/44'/0'/0'",
      showOnDevice: false,
    });
    expect(connector.call).toHaveBeenNthCalledWith(3, 'safe-7-session', 'evmGetAddress', ETH_ITEM);
    expect(connector.call).toHaveBeenNthCalledWith(4, 'safe-7-session', 'getFeatures', {});
  });

  it('allNetworkGetAddress verifies expected Trezor device_id before address calls', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    (connector.call as CallMock).mockResolvedValueOnce({
      device_id: 'actual-device-id',
    });

    const result = await adapter.allNetworkGetAddress('safe-7', 'expected-device-id', {
      bundle: [
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
          showOnDevice: true,
        },
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.DeviceMismatch);
      expect(result.payload.params).toEqual({
        expected: 'expected-device-id',
        actual: 'actual-device-id',
      });
    }
    expect(connector.call).toHaveBeenCalledTimes(1);
    expect(connector.call).toHaveBeenCalledWith('safe-7-session', 'getFeatures', {});
  });

  it('uses batch BLE context and keeps host fields out of firmware calls', async () => {
    const { connector, adapter } = setup();
    (connector.call as CallMock).mockImplementation(async (_session, method) => {
      if (method === 'getFeatures') return { device_id: 'safe-7' };
      if (method === 'createAppSession') return { protocol: 'v1' };
      return { address: 'verified-address' };
    });
    const result = await adapter.allNetworkGetAddress('stale-usb', 'safe-7', {
      useEmptyPassphrase: true,
      knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
      extra: { dbDeviceId: 'trezor-db' },
      allowDeviceSelection: false,
      bundle: [{ network: 'evm', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0" }],
    });
    expect(result.success).toBe(true);
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledWith('safe-7', { transportType: 'ble' });
    expect(connector.searchDevices).not.toHaveBeenCalled();
    for (const call of (connector.call as CallMock).mock.calls) {
      expect(call[0]).toBe('safe-7-session');
      expect(call[2]).not.toHaveProperty('extra');
      expect(call[2]).not.toHaveProperty('knownConnections');
      expect(call[2]).not.toHaveProperty('bundle');
    }
  });

  it('does not reconnect for batch identity after a successful address loses its connection', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    const disconnected = (connector.on as jest.Mock).mock.calls.find(
      ([event]) => event === 'device-disconnect'
    )?.[1] as (data: { connectId: string }) => void;
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'v1' })
      .mockImplementationOnce(async () => {
        disconnected({ connectId: 'safe-7' });
        return { address: 'verified-address' };
      });
    const result = await adapter.allNetworkGetAddress('safe-7', '', {
      useEmptyPassphrase: true,
      bundle: [{ network: 'evm', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.payload.code).toBe(HardwareErrorCode.DeviceDisconnected);
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.call).toHaveBeenCalledTimes(2);
  });

  it('pins all-network feature and address calls to the common operation target', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    (connector.call as CallMock)
      .mockResolvedValueOnce({
        address: '0x1234567890123456789012345678901234567890',
        path: "m/44'/60'/0'/0/0",
      })
      .mockResolvedValueOnce({ device_id: 'trezor-device-uuid-abc' });

    const result = await adapter.allNetworkGetAddress('stale-or-unrelated-connect-id', '', {
      operationId,
      bundle: [
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(
      (connector.call as CallMock).mock.calls.every(call => call[0] === 'safe-7-session')
    ).toBe(true);
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('rejects conflicting all-network operation ids before device I/O', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);
    jest.clearAllMocks();

    const result = await adapter.allNetworkGetAddress(operationId, '', {
      operationId: createHardwareOperationId('trezor'),
      bundle: [
        {
          network: 'eth',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
        },
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.payload.code).toBe(HardwareErrorCode.InvalidParams);
    expect(connector.call).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
  });

  it('searchDevices preserves currently-connected devices that the rescan missed', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    // Rescan finds a different device — connected 'safe-7' is missing from scan.
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([
      { connectId: 'safe-5', deviceId: 'safe-5', name: 'Trezor Safe 5', model: 'T3T1' },
    ]);

    const devices = await adapter.searchDevices();
    const connectIds = devices.map(d => d.connectId).sort();
    expect(connectIds).toEqual(['safe-5', 'safe-7']);

    // Both are queryable via getDeviceInfo
    await expect(adapter.getDeviceInfo('safe-7', 'safe-7')).resolves.toMatchObject({
      success: true,
    });
    await expect(adapter.getDeviceInfo('safe-5', 'safe-5')).resolves.toMatchObject({
      success: true,
    });
  });

  it('passes waitForAllTransports through to the connector search', async () => {
    const { connector, adapter } = setup();

    await adapter.searchDevices({ waitForAllTransports: true });

    expect(connector.searchDevices).toHaveBeenCalledWith({ waitForAll: true });
  });

  it('searchDevices still evicts scanned-missing devices with no active session', async () => {
    const { connector, adapter } = setup();

    // First scan populates 'safe-7' (no connect).
    await adapter.searchDevices();

    // Second scan doesn't find 'safe-7'; it should be evicted since no session.
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([]);
    const devices = await adapter.searchDevices();
    expect(devices).toHaveLength(0);
  });

  const bleDisconnected = () =>
    Object.assign(new Error('Trezor BLE device disconnected'), {
      code: HardwareErrorCode.DeviceDisconnected,
    });

  it.each([
    ['ends a one-shot call on DeviceDisconnected without a fresh session', ['disconnect'], 1],
    [
      'surfaces the first business-call disconnect without retrying',
      ['session-empty-1', 'disconnect', 'session-empty-2', 'disconnect'],
      2,
    ],
  ])('%s', async (_title, callSteps, expectedCalls) => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');
    const disconnectError = bleDisconnected();
    for (const step of callSteps) {
      if (step === 'disconnect')
        (connector.call as CallMock).mockRejectedValueOnce(disconnectError);
      else
        (connector.call as CallMock).mockResolvedValueOnce({ protocol: 'thp', thpSessionId: step });
    }
    // A reconnect would land on a different physical device.
    (connector.connect as ConnectMock).mockResolvedValueOnce(
      trezorSession('safe-5-session', { deviceId: 'safe-5' })
    );

    const result = await adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceDisconnected },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.call).toHaveBeenCalledTimes(expectedCalls);
  });

  it.each([
    [
      'does not replay a signing method after an ambiguous disconnect',
      false,
      HardwareErrorCode.DeviceDisconnected,
    ],
    [
      'ends a pinned signing operation with an ambiguous-operation marker',
      true,
      HardwareErrorCode.OperationEnded,
    ],
  ])('%s', async (_title, pinned, code) => {
    const { connector, adapter } = setup();
    const connected = await connectOperation(adapter);
    const pin = pinned ? { operationId: connected } : {};
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'signing-session' })
      .mockRejectedValueOnce(bleDisconnected());

    const result = await adapter.evmSignMessage(pin.operationId ?? 'safe-7', 'safe-7', {
      path: EVM_PATH,
      message: 'hello',
      ...pin,
      useEmptyPassphrase: true,
    });

    expect(result).toMatchObject({
      success: false,
      payload: {
        code,
        recovery: { scope: 'unknown' },
        params: { ...pin, operationMayHaveCompleted: true, method: 'evmSignMessage' },
      },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.call).toHaveBeenCalledTimes(2);
  });

  it('keeps the USB call when its original key is also the same device BLE endpoint', async () => {
    const { connector, adapter } = setup({
      ...createConnector(),
      availableTransports: ['usb', 'ble'],
    });
    (connector.connect as ConnectMock)
      .mockResolvedValueOnce(trezorSession())
      .mockResolvedValueOnce(
        trezorSession('usb-session', { connectId: 'usb-link', connectionType: 'usb' })
      );
    await connectOperation(adapter);
    await connectOperation(adapter, 'usb-link');
    const reply = deferNext<{ device_id: string }>();
    (connector.call as CallMock).mockImplementationOnce(reply.next);
    const result = adapter.getFeatures('safe-7', {
      expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      knownConnections: [{ transport: 'ble', connectId: 'safe-7' }],
      supportedTransports: ['usb'],
    });
    await reply.started;
    await adapter.disconnectTransport('ble');
    reply.resolve({ device_id: 'safe-7' });
    await expect(result).resolves.toMatchObject({ success: true });
    expect(connector.call).toHaveBeenCalledWith('usb-session', 'getFeatures', expect.anything());
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
  });

  function combinedSetup() {
    const child = (connectionType: 'usb' | 'ble'): IConnector => {
      const device = {
        connectId: connectionType,
        deviceId: connectionType,
        connectionType,
        name: 'Test',
      };
      return {
        ...createConnector(),
        connectionType,
        searchDevices: jest.fn().mockResolvedValue([device]),
        connect: jest.fn().mockResolvedValue({
          sessionId: connectionType,
          deviceInfo: { ...device, vendor: 'trezor', model: 'T3W1', firmwareVersion: '' },
        }),
      };
    };
    const usb = child('usb');
    const ble = child('ble');
    const sdk = new TrezorAdapter(createCombinedConnector([usb, ble]));
    sdk.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
      sdk.uiResponse({ type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION, payload: { granted: true } })
    );
    return { sdk, usb, ble };
  }

  it.each(['usb', 'ble'] as const)(
    'isolates a pending %s close from sibling discovery and connect',
    async transportType => {
      const pair = combinedSetup();
      const { sdk } = pair;
      const other = transportType === 'usb' ? 'ble' : 'usb';
      await sdk.searchDevices({ transportType });
      expect((await sdk.connectDevice(transportType)).success).toBe(true);
      await sdk.searchDevices({ transportType: other });
      let finish!: () => void;
      const closing = new Promise<void>(resolve => {
        finish = resolve;
      });
      (pair[transportType].disconnect as jest.Mock).mockReturnValueOnce(closing);
      const reset = sdk.disconnectTransport(transportType);
      try {
        expect(pair[transportType].disconnect).toHaveBeenCalledTimes(1);
        const busy = { success: false, payload: { code: HardwareErrorCode.DeviceBusyInternal } };
        await expect(sdk.connectDevice('')).resolves.toMatchObject(busy);
        await expect(sdk.connectDevice('unknown-alias')).resolves.toMatchObject(busy);
        await expect(sdk.connectDevice(transportType)).resolves.toMatchObject(busy);
        expect(pair[transportType].connect).toHaveBeenCalledTimes(1);
        const scan = sdk.searchDevices({ transportType: other });
        const connect = sdk.connectDevice(other);
        await new Promise(resolve => setImmediate(resolve));
        expect(await Promise.race([scan, Promise.resolve([])])).toHaveLength(1);
        await expect(connect).resolves.toMatchObject({ success: true });
        expect(pair[other].connect).toHaveBeenCalledTimes(1);
        sdk.resetState();
        await new Promise(resolve => setImmediate(resolve));
        expect(pair[other].disconnect).not.toHaveBeenCalled();
      } finally {
        finish();
        await reset;
        await sdk.dispose();
      }
    }
  );

  it('isolates a pending BLE close during USB THP preparation', async () => {
    const { sdk, usb, ble } = combinedSetup();
    await sdk.searchDevices({ transportType: 'ble' });
    await connectOperation(sdk, 'ble');
    await sdk.searchDevices({ transportType: 'usb' });
    const operation = await connectOperation(sdk, 'usb');
    const thp = deferNext<unknown>();
    const close = deferNext<void>();
    (ble.disconnect as jest.Mock).mockImplementationOnce(close.next);
    (usb.call as CallMock)
      .mockImplementationOnce(thp.next)
      .mockResolvedValue({ signature: 'mock' });
    const signing = sdk.evmSignMessage(operation, 'usb', {
      path: "m/44'/60'/0'/0/0",
      message: 'test',
      useEmptyPassphrase: true,
      operationId: operation,
    });
    await thp.started;
    const reset = sdk.disconnectTransport('ble');
    await close.started;
    try {
      thp.resolve({ protocol: 'thp', thpSessionId: 'session-empty' });
      await expect(signing).resolves.toMatchObject({ success: true });
      expect((usb.call as CallMock).mock.calls.map(([, method]) => method)).toEqual([
        '__thpCreateSession',
        'evmSignMessage',
      ]);
    } finally {
      close.resolve(undefined);
      await reset;
      await sdk.dispose();
    }
  });

  it('cancels cold connectDevice BLE pairing on disconnectTransport("ble")', async () => {
    const { sdk, usb, ble } = combinedSetup();
    const notFound = Object.assign(new Error('no usb'), { code: HardwareErrorCode.DeviceNotFound });
    (usb.connect as ConnectMock).mockRejectedValueOnce(notFound);
    const blePending = deferNext<Awaited<ReturnType<IConnector['connect']>>>();
    (ble.connect as ConnectMock).mockImplementationOnce(blePending.next);
    const connecting = sdk.connectDevice('ble-cold');
    await blePending.started;
    try {
      await sdk.disconnectTransport('ble');
      expect(ble.cancel).toHaveBeenCalledWith('ble-cold');
      blePending.reject(
        Object.assign(new Error('cancelled'), { code: HardwareErrorCode.BlePairingCancelled })
      );
      await expect(connecting).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });
    } finally {
      await sdk.dispose();
    }
  });

  it('rechecks a rejected USB locator only after a new attachment during BLE selection', async () => {
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    timerJest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    const { sdk, usb } = combinedSetup();
    const connectId = 'trezor-webusb-1209-53c1-0';
    let attachment = 0;
    const published = jest.fn();
    sdk.on(DEVICE.CONNECT, published);
    sdk.on(UI_REQUEST.REQUEST_SELECT_DEVICE, () => {
      attachment ||= 1;
    });
    (usb.searchDevices as SearchDevicesMock).mockImplementation(async () =>
      attachment
        ? [
            {
              connectId,
              deviceId: connectId,
              name: 'USB',
              capabilities: { persistentDeviceIdentity: false },
              raw: { usbAttachmentId: attachment },
            },
          ]
        : []
    );
    (usb.connect as ConnectMock).mockImplementation(async (_, options) => {
      const deviceId = attachment === 1 ? 'wrong' : 'expected';
      assertTrezorDeviceIdentity(options?.trezorExpectedDeviceId ?? '', deviceId);
      const session = trezorSession('usb', { connectId, deviceId, connectionType: 'usb' });
      const emit = (usb.on as jest.Mock).mock.calls.find(
        ([event]) => event === 'device-connect'
      )?.[1];
      emit({ device: session.deviceInfo });
      return session;
    });
    const features = { device_id: 'expected' };
    (usb.call as CallMock)
      .mockResolvedValueOnce({ id: 1, features })
      .mockResolvedValueOnce(features);
    const result = sdk.getFeatures('', {
      refresh: true,
      expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'expected' },
      supportedTransports: ['usb', 'ble'],
      knownConnections: [],
      allowDeviceSelection: true,
    });
    try {
      await flush();
      timerJest.advanceTimersByTime(1500);
      await flush();
      expect(usb.connect).toHaveBeenCalledTimes(1);
      expect(published).not.toHaveBeenCalled();
      expect(usb.call).not.toHaveBeenCalled();
      attachment = 2;
      timerJest.advanceTimersByTime(1500);
      await flush();
      expect(usb.connect).toHaveBeenCalledTimes(2);
      await expect(result).resolves.toMatchObject({ success: true, payload: features });
      expect(published).toHaveBeenCalledTimes(1);
      expect(published).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ deviceId: 'expected' }) })
      );
    } finally {
      sdk.cancel();
      await sdk.dispose();
      timerJest.useRealTimers();
    }
  });

  it('blocks same-id reconnect until the late close event and closes only once', async () => {
    const { adapter, connector } = setup();
    const disconnected = (connector.on as jest.Mock).mock.calls.find(
      ([event]) => event === 'device-disconnect'
    )?.[1];
    await connectOperation(adapter);
    let finish!: () => void;
    const closing = new Promise<void>(resolve => {
      finish = resolve;
    });
    (connector.disconnect as jest.Mock).mockImplementationOnce(async () => {
      await closing;
      disconnected({ connectId: 'safe-7' });
    });
    const first = adapter.disconnectTransport('ble');
    const duplicate = adapter.disconnectTransport('ble');
    await new Promise(resolve => setImmediate(resolve));
    try {
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
      await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceBusyInternal },
      });
    } finally {
      finish();
      await Promise.all([first, duplicate]);
    }
    const operation = await connectOperation(adapter);
    await expect(adapter.getFeatures(operation)).resolves.toMatchObject({ success: true });
    expect(connector.connect).toHaveBeenCalledTimes(2);
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ble', 'before dispatch', 'identity', true],
    ['ble', 'after dispatch', 'identity', true],
    ['ble', 'after dispatch', true, true],
    ['ble', 'before dispatch', 'identity', false],
    ['ble', 'after dispatch', 'identity', false],
    ['ble', 'before dispatch', true, false],
    ['ble', 'after dispatch', true, false],
    ['ble', 'explicit release', true, false],
    ['ble', 'after dispatch', false, false],
    ['usb', 'after dispatch', true, false],
    ['usb', 'explicit release', true, false],
    ['usb', 'after dispatch', false, false],
  ] as const)(
    'preserves the outcome of a %s call ended %s (pinned=%s, eventFirst=%s)',
    async (transport, phase, target, eventFirst) => {
      const pinned = target === true;
      const deviceId = target === 'identity' ? 'device-identity' : 'safe-7';
      const { connector, adapter } = setup({ ...createConnector(), connectionType: transport });
      (connector.connect as ConnectMock).mockResolvedValueOnce(
        trezorSession('safe-7-session', { connectionType: transport, deviceId })
      );
      const operationId = await connectOperation(adapter);
      const beforeDispatch = phase === 'before dispatch';
      const explicit = phase === 'explicit release';
      const lateReply = deferNext<{ protocol: string; thpSessionId: string; signature: string }>();
      const call = connector.call as CallMock;
      if (!beforeDispatch) {
        call.mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'signing-session' });
      }
      call.mockImplementationOnce(lateReply.next);

      const response = adapter.evmSignMessage(
        pinned ? operationId : target === 'identity' ? '' : 'safe-7',
        deviceId,
        {
          path: EVM_PATH,
          message: 'hello',
          ...(pinned ? { operationId } : {}),
          useEmptyPassphrase: true,
        }
      );
      await lateReply.started;
      if (eventFirst) {
        const disconnected = (connector.on as jest.Mock).mock.calls.find(
          ([event]) => event === 'device-disconnect'
        )?.[1];
        disconnected({ connectId: 'safe-7' });
      }
      const ending = explicit
        ? adapter.releaseOperation(operationId)
        : adapter.disconnectTransport(transport);
      try {
        if (eventFirst || target === 'identity') {
          lateReply.resolve({ protocol: 'thp', thpSessionId: 'late', signature: 'signed' });
        }
        const result = await response;
        const ambiguous = !beforeDispatch && !explicit;
        expect(result).toMatchObject({
          success: false,
          payload: {
            code: pinned ? HardwareErrorCode.OperationEnded : HardwareErrorCode.DeviceDisconnected,
            recovery: { scope: ambiguous ? 'unknown' : 'operation' },
            params: {
              ...(pinned ? { operationId } : {}),
              reason: explicit ? 'explicit' : 'disconnect',
              ...(ambiguous && { operationMayHaveCompleted: true, method: 'evmSignMessage' }),
            },
          },
        });
        if (!ambiguous) {
          expect(result).not.toMatchObject({
            payload: { params: { operationMayHaveCompleted: true } },
          });
        }
      } finally {
        lateReply.resolve({
          protocol: 'thp',
          thpSessionId: 'signing-session',
          signature: 'signed',
        });
        await ending;
      }
      expect(call.mock.calls.filter(([, method]) => method === 'evmSignMessage')).toHaveLength(
        beforeDispatch ? 0 : 1
      );
    }
  );

  // Upstream switched DeviceJobQueue from per-device-parallel with preemption
  // to global FIFO with rejectIfBusy. The two replacement cases below pin the
  // new contract — anything that used to rely on preemption needs to live at
  // the application layer now.
  it('rejects a second call while the first is in flight (rejectIfBusy)', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    (connector.call as CallMock).mockImplementationOnce(() => new Promise(() => undefined));

    const first = adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);
    await new Promise(resolve => setImmediate(resolve));
    const second = await adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);

    expect(second.success).toBe(false);
    if (!second.success) {
      expect(second.payload.code).toBe(HardwareErrorCode.DeviceBusyInternal);
    }
    void first; // unhandled by design — first is a never-resolving mock
  });

  it('serializes calls across different devices (single global FIFO queue)', async () => {
    const { connector, adapter } = setup();
    (connector.connect as ConnectMock).mockImplementation(async (deviceId?: string) =>
      trezorSession(`${deviceId ?? 'safe-7'}-session`, {
        deviceId: deviceId ?? 'safe-7',
        connectId: deviceId ?? 'safe-7',
      })
    );

    await adapter.connectDevice('safe-7');
    await adapter.connectDevice('safe-5');

    // First call hangs; second call is rejected immediately because the
    // queue is busy. (Pre-upstream-rewrite this would have run in parallel.)
    (connector.call as CallMock).mockImplementationOnce(() => new Promise(() => undefined));

    const first = adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS);
    await new Promise(resolve => setImmediate(resolve));
    const second = await adapter.evmGetAddress('safe-5', 'safe-5', EVM_SILENT_PARAMS);

    expect(second.success).toBe(false);
    if (!second.success) {
      expect(second.payload.code).toBe(HardwareErrorCode.DeviceBusyInternal);
    }
    void first;
  });

  it('cancel aborts an in-flight call', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    (connector.call as CallMock).mockImplementationOnce(() => new Promise(() => undefined));

    const inFlight = adapter.evmGetAddress(operationId, 'safe-7', {
      path: "m/44'/60'/0'/0/0",
      showOnDevice: false,
      useEmptyPassphrase: true,
      operationId,
    });

    // Give the queue time to start the job.
    await new Promise(resolve => setImmediate(resolve));

    adapter.cancel('safe-7');

    const result = await inFlight;
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
    }
    expect((await adapter.getDeviceInfo(operationId, '')).success).toBe(true);
  });

  it('does not overlap a retry with a connector call that outlived cancellation', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    const resolveRawCall = holdNextCall(connector);
    const inFlight = adapter.getFeatures(operationId, {
      operationId,
    });
    await new Promise(resolve => setImmediate(resolve));

    adapter.cancel(operationId);
    const cancelled = await inFlight;
    expect(cancelled).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });

    const earlyRetry = await adapter.getFeatures(operationId, {
      operationId,
    });
    expect(earlyRetry).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });
    expect(connector.call).toHaveBeenCalledTimes(1);

    resolveRawCall({ device_id: 'safe-7' });
    await new Promise(resolve => setImmediate(resolve));
    const settledRetry = await adapter.getFeatures(operationId, {
      operationId,
    });
    expect(settledRetry.success).toBe(true);
    expect(connector.call).toHaveBeenCalledTimes(2);
  });

  it('waits for a cancelled raw call before releasing its operation session', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    const resolveRawCall = holdNextCall(connector);
    const inFlight = adapter.getFeatures(operationId, {
      operationId,
    });
    await new Promise(resolve => setImmediate(resolve));
    adapter.cancel(operationId);
    await expect(inFlight).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });

    const release = adapter.releaseOperation(operationId);
    await new Promise(resolve => setImmediate(resolve));
    expect(connector.disconnect).not.toHaveBeenCalled();
    await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });

    resolveRawCall({ device_id: 'safe-7' });
    await release;
    expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
    await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({ success: true });
  });

  it('applies the cancelled-call drain guard to passphrase discovery', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    const resolveRawCall = holdNextCall(connector);
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'passphrase-session' })
      .mockResolvedValueOnce({ publicKey: 'wallet-public-key' })
      .mockResolvedValueOnce({ passphrase_protection: true });

    const inFlight = adapter.getPassphraseState(operationId);
    await new Promise(resolve => setImmediate(resolve));
    adapter.cancel(operationId);

    const cancelled = await inFlight;
    expect(cancelled).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });

    const earlyRetry = await adapter.getPassphraseState(operationId);
    expect(earlyRetry).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });
    expect(connector.call).toHaveBeenCalledTimes(1);

    resolveRawCall({ protocol: 'thp', thpSessionId: 'cancelled-session' });
    await new Promise(resolve => setImmediate(resolve));

    const settledRetry = await adapter.getPassphraseState(operationId);
    expect(settledRetry).toEqual({ success: true, payload: 'wallet-public-key' });
    expect(connector.call).toHaveBeenCalledTimes(4);
  });

  it('retains a pinned operation for the complete passphrase discovery job', async () => {
    const { connector, adapter } = setup();
    const operationId = await connectOperation(adapter);

    const operations = (
      adapter as unknown as {
        _operations: {
          retain(operationId: string): () => void;
        };
      }
    )._operations;
    const originalRetain = operations.retain.bind(operations);
    const release = jest.fn();
    const retain = jest.spyOn(operations, 'retain').mockImplementation(operationId => {
      const originalRelease = originalRetain(operationId);
      return () => {
        release();
        originalRelease();
      };
    });
    (connector.call as CallMock)
      .mockResolvedValueOnce({ protocol: 'thp', thpSessionId: 'passphrase-session' })
      .mockResolvedValueOnce({ publicKey: 'wallet-public-key' })
      .mockResolvedValueOnce({ passphrase_protection: true });

    await expect(
      adapter.getPassphraseState(operationId, undefined, {
        expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'safe-7' },
      })
    ).resolves.toEqual({
      success: true,
      payload: 'wallet-public-key',
    });
    expect(retain).toHaveBeenCalledWith(operationId);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rejects a pinned passphrase job for another device before wallet calls', async () => {
    const { connector, adapter } = setup();
    const connected = await adapter.connectDevice('safe-7');
    if (!connected.success) throw new Error('Test connection failed');
    (connector.call as CallMock).mockClear();
    const result = await adapter.getPassphraseState(connected.payload, undefined, {
      expectedDeviceIdentity: { vendor: 'trezor', type: 'deviceId', value: 'different-device' },
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceMismatch },
    });
    expect(connector.call).not.toHaveBeenCalled();
    expect(connector.connect).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect while a cancelled raw call is draining after resetState', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    const resolveRawCall = holdNextCall(connector);
    const inFlight = adapter.getFeatures('safe-7');
    await new Promise(resolve => setImmediate(resolve));
    adapter.cancel('safe-7');
    await expect(inFlight).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });

    adapter.resetState();
    await expect(adapter.getFeatures('safe-7')).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);

    resolveRawCall({ device_id: 'safe-7' });
    await new Promise(resolve => setImmediate(resolve));
    await expect(adapter.getFeatures('safe-7')).resolves.toMatchObject({ success: true });
    expect(connector.connect).toHaveBeenCalledTimes(2);
  });

  it('retires a connect that resolves after resetState without overlapping its replacement', async () => {
    const { connector, adapter } = setup();
    const connect = deferNext<ConnectorSession>();
    (connector.connect as ConnectMock).mockImplementationOnce(connect.next);

    const first = adapter.connectDevice('safe-7');
    await new Promise(resolve => setImmediate(resolve));
    adapter.resetState();

    await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });
    expect(connector.connect).toHaveBeenCalledTimes(1);

    connect.resolve(trezorSession('late-safe-7-session'));
    await expect(first).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    expect(connector.disconnect).toHaveBeenCalledWith('late-safe-7-session');
    await expect(adapter.getDeviceInfo('safe-7', '')).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });

    await expect(adapter.connectDevice('safe-7')).resolves.toMatchObject({ success: true });
    expect(connector.connect).toHaveBeenCalledTimes(2);
  });

  it('resetState disconnects the old session before allowing a fresh connection', async () => {
    const { connector, adapter } = setup();
    let resolveDisconnect: () => void = () => undefined;
    (connector.disconnect as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveDisconnect = resolve;
        })
    );
    await adapter.connectDevice('safe-7');

    adapter.resetState();

    await expect(
      adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS)
    ).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceBusyInternal },
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
    expect(connector.connect).toHaveBeenCalledTimes(1);

    resolveDisconnect();
    await new Promise(resolve => setImmediate(resolve));
    await expect(
      adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS)
    ).resolves.toMatchObject({ success: true });
    expect(connector.connect).toHaveBeenCalledTimes(2);
  });

  it('search reset waits for the previous session to disconnect before scanning', async () => {
    const { connector, adapter } = setup();
    await adapter.connectDevice('safe-7');

    await expect(adapter.searchDevices({ resetSession: true })).resolves.toHaveLength(1);

    expect(connector.disconnect).toHaveBeenCalledWith('safe-7-session');
    expect(connector.searchDevices).toHaveBeenCalledTimes(1);
    await expect(
      adapter.evmGetAddress('safe-7', 'safe-7', EVM_SILENT_PARAMS)
    ).resolves.toMatchObject({ success: true });
    expect(connector.connect).toHaveBeenCalledTimes(2);
  });

  it('searchDevices fills "unknown" for missing model + firmwareVersion', async () => {
    const { connector, adapter } = setup();
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([
      { connectId: 'mystery-trezor', deviceId: 'mystery-trezor', name: 'Trezor' },
    ]);

    const devices = await adapter.searchDevices();

    expect(devices[0]).toMatchObject({
      model: 'unknown',
      firmwareVersion: 'unknown',
    });
  });

  it('searchDevices uses per-device connectionType over the nominal connector value', async () => {
    // A combined USB+BLE connector reports a nominal connectionType (here
    // 'ble') but tags each discovered device with its real transport. The
    // adapter must surface the per-device value so hosts can tell a USB entry
    // from a BLE one (needed by the USB→BLE binding picker), and fall back to
    // the connector's value only when a device is untagged.
    const connector = createConnector(); // connector.connectionType === 'ble'
    (connector.searchDevices as SearchDevicesMock).mockResolvedValueOnce([
      { connectId: 'usb-sn', deviceId: 'dev-1', name: 'Trezor USB', connectionType: 'usb' },
      { connectId: 'ble-mac', deviceId: 'dev-1', name: 'Trezor BLE', connectionType: 'ble' },
      { connectId: 'untagged', deviceId: 'dev-2', name: 'Trezor' },
    ]);

    const adapter = new TrezorAdapter(connector);
    const devices = await adapter.searchDevices();

    const byConnectId = Object.fromEntries(devices.map(d => [d.connectId, d.connectionType]));
    expect(byConnectId['usb-sn']).toBe('usb');
    expect(byConnectId['ble-mac']).toBe('ble');
    // Untagged → falls back to the connector's nominal value.
    expect(byConnectId.untagged).toBe('ble');
  });
});

/**
 * Type-only: Trezor's public method signature must not accept Ledger's
 * whole-RLP shape — the compile error is the first line of defense before
 * the connector's runtime InvalidParams guard (PR #824 review finding).
 */
function typeOnlyTrezorEvmSignTxShape(adapter: TrezorAdapter) {
  void adapter.evmSignTransaction('connect-1', 'device-1', {
    path: "m/44'/60'/0'/0/0",
    // @ts-expect-error Trezor consumes structured fields; serializedTx is Ledger-only.
    serializedTx: '0xdeadbeef',
  });
}
void typeOnlyTrezorEvmSignTxShape;

describe('TrezorAdapter._sanitizeForLog', () => {
  const sanitize = (value: unknown, methodName?: string, role?: 'params' | 'result') =>
    (
      TrezorAdapter as unknown as {
        _sanitizeForLog(v: unknown, m?: string, r?: 'params' | 'result'): unknown;
      }
    )._sanitizeForLog(value, methodName, role) as Record<string, unknown>;

  it('redacts secrets: red-line (pin/passphrase/THP keys) + seed-level', () => {
    const secrets: Record<string, unknown> = {
      pin: '1234',
      passphrase: 'secret',
      passphraseState: 'st',
      password: 'pw',
      credential: 'c',
      credentials: [{ credential: 'c' }],
      host_static_key: 'hk',
      trezor_static_public_key: 'tk',
      entropy: 'deadbeef',
      mnemonic: 'abandon abandon',
      mnemonics: ['abandon'],
      seed: 'seedhex',
      word: 'abandon',
      words: ['abandon'],
      privateKey: 'pk',
      xprv: 'xprv-material',
      session: 'session-hex',
      session_id: 'session-hex',
      knownConnections: [{ deviceId: 'safe-7', bleConnectId: 'safe-7' }],
      extra: { anything: 1 },
    };
    const out = sanitize(secrets);
    for (const key of Object.keys(secrets)) {
      expect(out[key]).toMatch(/^<redacted len=\d+>$/);
    }
  });

  it('matches keys after normalization, so snake_case secrets are redacted too', () => {
    const out = sanitize({
      private_key: 'pk',
      chain_code_keep: 'not-sensitive',
      node: { private_key: 'pk2', public_key: 'pub' },
    });
    expect(out.private_key).toBe('<redacted len=2>');
    expect(out.chain_code_keep).toBe('not-sensitive');
    expect((out.node as Record<string, unknown>).private_key).toBe('<redacted len=3>');
    // Public keys are reduced to their length, never logged in full.
    expect((out.node as Record<string, unknown>).public_key).toBe('… len=3');
  });

  it('summarizes binary values by length and hash instead of flattening them', () => {
    const out = sanitize({ definitions: new ArrayBuffer(8), raw: new Uint8Array(4) });
    expect(out.definitions).toMatch(/^<hex len=8 sha256=[0-9a-f]{16}>$/);
    expect(out.raw).toMatch(/^<hex len=4 sha256=[0-9a-f]{16}>$/);
  });

  it('summarizes a signing method body instead of logging it or dropping it wholesale', () => {
    const out = sanitize(
      { path: "m/44'/60'/0'/0/0", message: 'hello', address: '0xabc' },
      'evmSignMessage'
    );
    expect(out).toEqual({
      path: "m/44'/60'/0'/0/0",
      message: expect.stringMatching(/^<str len=5 sha256=[0-9a-f]{16}>$/),
      address: '<addr len=5>',
    });
    expect(JSON.stringify(out)).not.toContain('hello');
  });

  it('keeps reproduction fields while reducing transaction contents to length + hash', () => {
    const tx = {
      to: '0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b9f0e',
      value: '0x16345785d8a0000',
      data: `0xa9059cbb${'00'.repeat(64)}`,
      address: 'bc1qexampleexampleexampleexample',
      path: "m/84'/0'/0'/0/0",
      chainId: 1,
      message: 'hello',
    };
    const out = sanitize({ ...tx }, 'evmSignTransaction');
    expect(out).toEqual({
      to: '0x1a2b…9f0e',
      value: '<amount>',
      data: expect.stringMatching(new RegExp(`^<hex len=${tx.data.length} sha256=[0-9a-f]{16}>$`)),
      address: 'bc1qex…mple',
      path: tx.path,
      chainId: 1,
      message: expect.stringMatching(/^<str len=5 sha256=[0-9a-f]{16}>$/),
    });
  });

  it('redacts nested secrets while keeping sibling tx fields', () => {
    const out = sanitize({ params: { mnemonic: 'x', value: '0x1' } });
    const params = out.params as Record<string, unknown>;
    expect(params.mnemonic).toBe('<redacted len=1>');
    expect(params.value).toBe('<amount>');
  });
});
