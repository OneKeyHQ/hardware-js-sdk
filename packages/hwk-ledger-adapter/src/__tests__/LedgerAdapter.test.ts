import {
  EConnectorInteraction,
  HardwareErrorCode,
  SDK,
  UI_REQUEST,
  UI_RESPONSE,
  createCombinedConnector,
  createHardwareOperationId,
  createHwkError,
  deriveDeviceFingerprint,
  parseHardwareRuntimeId,
  serializeConnectorError,
} from '@onekeyfe/hwk-adapter-core';

import { LedgerAdapter } from '../adapter/LedgerAdapter';
import { ERROR_TAG } from '../errors';
import { ledgerQueueKey } from '../utils/queueKey';
import { onSdkEvent } from '../utils/sdkEventBus';

import type {
  ConnectorDevice,
  ConnectorEventMap,
  ConnectorEventType,
  ConnectorSearchDevicesOptions,
  ConnectorSession,
  IConnector,
  OperationRegistry,
} from '@onekeyfe/hwk-adapter-core';

function createMockConnector(): IConnector & {
  _handlers: Map<string, Set<(...args: unknown[]) => void>>;
  _emit: <K extends ConnectorEventType>(event: K, data: ConnectorEventMap[K]) => void;
  // Tests configure this with raw payloads / rejections; `call` wraps it into
  // the ConnectorCallResult contract (success:false instead of throwing).
  callImpl: jest.Mock;
} {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  const callImpl = jest.fn().mockResolvedValue({});

  const connector = {
    callImpl,
    _handlers: handlers,
    _emit<K extends ConnectorEventType>(event: K, data: ConnectorEventMap[K]) {
      const set = handlers.get(event);
      if (set) {
        for (const handler of set) {
          handler(data);
        }
      }
    },

    connectionType: 'usb' as const,

    searchDevices: jest.fn().mockResolvedValue([
      {
        connectId: 'dev-1',
        deviceId: 'dev-1',
        name: 'Nano X',
        model: 'nanoX',
      } as ConnectorDevice,
    ]),

    connect: jest.fn().mockResolvedValue({
      sessionId: 'session-abc',
      deviceInfo: {
        vendor: 'ledger',
        model: 'nanoX',
        firmwareVersion: 'unknown',
        deviceId: 'dev-1',
        connectId: 'dev-1',
        connectionType: 'usb',
      },
    } as ConnectorSession),

    disconnect: jest.fn().mockResolvedValue(undefined),

    // Wraps callImpl into the ConnectorCallResult contract: device failures
    // resolve as { success:false, error } rather than rejecting.
    call: jest.fn(async (sessionId: string, method: string, params: unknown) => {
      try {
        const payload = await callImpl(sessionId, method, params);
        return { success: true, payload };
      } catch (error) {
        return { success: false, error: serializeConnectorError(error) };
      }
    }),

    cancel: jest.fn().mockResolvedValue(undefined),

    uiResponse: jest.fn(),

    on: jest.fn().mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
      if (!handlers.has(event)) {
        handlers.set(event, new Set());
      }
      handlers.get(event)!.add(handler);
    }),

    off: jest.fn().mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
      handlers.get(event)?.delete(handler);
    }),

    reset: jest.fn(),

    configure: jest.fn().mockResolvedValue(undefined),
  };

  return connector;
}

function ledgerSession(
  sessionId: string,
  deviceInfo: Partial<ConnectorSession['deviceInfo']> = {}
): ConnectorSession {
  return {
    sessionId,
    deviceInfo: {
      vendor: 'ledger',
      model: 'nanoX',
      firmwareVersion: 'unknown',
      deviceId: deviceInfo.connectId ?? 'dev-1',
      connectId: 'dev-1',
      connectionType: 'usb',
      ...deviceInfo,
    },
  } as ConnectorSession;
}

const EVM_ADDR = '0x1111111111111111111111111111111111111111';

async function waitForCondition(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    if (condition()) return;
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  }
}

/** Bounded wait: a regression that leaves `promise` hanging fails the test instead of timing it out. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms = 100
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ settled: false }>(resolve => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  try {
    return await Promise.race([
      promise.then(value => ({ settled: true as const, value })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('LedgerAdapter', () => {
  let adapter: LedgerAdapter;
  let connector: ReturnType<typeof createMockConnector>;

  beforeEach(async () => {
    jest.clearAllMocks();
    connector = createMockConnector();
    adapter = new LedgerAdapter(connector);
    // Auto-reply granted=true for permission requests so tests that don't
    // explicitly exercise the permission flow proceed normally.
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: true },
      });
    });
  });

  describe('desktop connection attempts', () => {
    beforeEach(() => {
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    });

    it.each([false, true])('rediscovers USB after both scans failed (reset=%s)', async reset => {
      let usbPresent = false;
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        usbPresent && options?.transportType === 'usb'
          ? [{ connectId: 'dev-1', connectionType: 'usb', name: 'Ledger USB' }]
          : []
      );
      try {
        expect((await adapter.getLedgerFirmwareVersion('')).success).toBe(false);
        expect(
          connector.searchDevices.mock.calls.map(([options]) => options?.transportType)
        ).toEqual(['usb', 'ble']);
        usbPresent = true;
        if (reset) await adapter.searchDevices({ resetSession: true, transportType: 'usb' });
        const previousScans = connector.searchDevices.mock.calls.length;
        expect((await adapter.getLedgerFirmwareVersion('')).success).toBe(true);
        expect(connector.searchDevices.mock.calls.slice(previousScans)).toEqual([
          [{ transportType: 'usb', waitForAll: undefined }],
        ]);
        expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'usb' });
        expect(adapter.activeTransport).toBe('hid');
      } finally {
        await adapter.dispose();
      }
    });

    it.each(['', 'legacy-usb-id'])(
      'selects BLE for an unchecked install when USB is absent (target=%s)',
      async target => {
        connector.searchDevices.mockImplementation(
          async (options?: ConnectorSearchDevicesOptions) =>
            options?.transportType === 'usb'
              ? []
              : [{ connectId: 'dev-1', connectionType: 'ble', name: 'Ledger BLE' }]
        );
        connector.connect.mockResolvedValue(
          ledgerSession('ble-session', { connectionType: 'ble' })
        );
        selectDevOneWhenOffered();
        acknowledgeBindings();
        try {
          expect((await adapter.installApp(target, 'Tron')).success).toBe(true);
          expect(connector.searchDevices.mock.calls[0][0]?.transportType).toBe('usb');
          expect(connector.searchDevices.mock.calls[1][0]?.transportType).toBe('ble');
          expect(connector.connect).toHaveBeenCalledTimes(1);
          expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'ble' });
          expect(connector.call).toHaveBeenCalledWith('ble-session', 'installApp', {
            appName: 'Tron',
          });
          expect(adapter.activeTransport).toBe('ble');
        } finally {
          await adapter.dispose();
        }
      }
    );

    it.each([false, true])(
      'selects BLE for a missing chain without a fingerprint (typed USB hint=%s)',
      async typedHint => {
        connector.searchDevices.mockImplementation(
          async (options?: ConnectorSearchDevicesOptions) =>
            options?.transportType === 'usb'
              ? []
              : [{ connectId: 'dev-1', connectionType: 'ble', name: 'Ledger BLE' }]
        );
        connector.connect.mockResolvedValue(
          ledgerSession('ble-session', { connectionType: 'ble' })
        );
        connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
        selectDevOneWhenOffered();
        acknowledgeBindings();
        try {
          const result = await adapter.evmGetAddress(typedHint ? '' : 'legacy-usb-id', '', {
            path: "m/44'/60'/0'/0/0",
            ...(typedHint
              ? { knownConnections: [{ transport: 'usb' as const, connectId: 'legacy-usb-id' }] }
              : {}),
          });
          expect(result.success).toBe(true);
          expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'ble' });
          expect(connector.callImpl).toHaveBeenCalledTimes(1);
        } finally {
          await adapter.dispose();
        }
      }
    );

    it('does not substitute an unrelated USB device while waiting for a BLE selection', async () => {
      let usbAppeared = false;
      let requestId: string | undefined;
      connector.searchDevices.mockImplementation(
        async (options?: ConnectorSearchDevicesOptions) => {
          if (options?.transportType === 'usb') {
            return usbAppeared
              ? [{ connectId: 'usb-other', connectionType: 'usb', name: 'Other Ledger' }]
              : [];
          }
          return [{ connectId: 'dev-1', connectionType: 'ble', name: 'Ledger BLE' }];
        }
      );
      connector.connect.mockResolvedValue(ledgerSession('ble-session', { connectionType: 'ble' }));
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        requestId = event.payload.requestId;
        usbAppeared = true;
      });
      acknowledgeBindings();
      const pending = adapter.installApp('legacy-usb-id', 'Tron');
      try {
        await waitForCondition(
          () =>
            connector.searchDevices.mock.calls.filter(
              ([options]) => options?.transportType === 'usb'
            ).length >= 2
        );
        expect(requestId).toBeDefined();
        expect((await settleWithin(pending, 30)).settled).toBe(false);
        expect(connector.connect).not.toHaveBeenCalled();
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { requestId, sdkConnectId: 'dev-1' },
        });
        expect((await pending).success).toBe(true);
        expect(connector.connect).toHaveBeenCalledTimes(1);
        expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'ble' });
      } finally {
        await adapter.dispose();
      }
    });

    it('keeps a live BLE operation pinned and discovers USB only for the next operation', async () => {
      let usbPresent = false;
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        options?.transportType === 'usb' && usbPresent
          ? [{ connectId: 'usb-next', connectionType: 'usb', name: 'Ledger USB' }]
          : []
      );
      connector.connect.mockImplementation(async (connectId: string) =>
        ledgerSession(connectId === 'usb-next' ? 'usb-session' : 'ble-session', {
          connectId,
          connectionType: connectId === 'usb-next' ? 'usb' : 'ble',
        })
      );
      try {
        const acquired = await adapter.acquireOperation('', {
          knownConnections: [{ transport: 'ble', connectId: 'ble-known' }],
        });
        if (!acquired.success) throw new Error('Fixture BLE acquisition failed');
        const bleOperation = acquired.payload;
        const previousScans = connector.searchDevices.mock.calls.length;
        usbPresent = true;
        expect((await adapter.installApp(bleOperation, 'Tron')).success).toBe(true);
        expect(connector.searchDevices).toHaveBeenCalledTimes(previousScans);
        expect(connector.call).toHaveBeenLastCalledWith('ble-session', 'installApp', {
          appName: 'Tron',
        });
        expect((await adapter.listInstalledNames(bleOperation)).success).toBe(true);
        expect(connector.searchDevices).toHaveBeenCalledTimes(previousScans);
        expect(connector.call).toHaveBeenLastCalledWith('ble-session', 'listInstalledNames', {});
        expect(connector.connect).toHaveBeenCalledTimes(1);

        await adapter.releaseOperation(bleOperation);
        const next = await adapter.acquireOperation('', { knownConnections: [] });
        if (!next.success) throw new Error('Fixture USB acquisition failed');
        expect(next.payload).not.toBe(bleOperation);
        expect(connector.searchDevices.mock.calls[previousScans][0]?.transportType).toBe('usb');
        expect(connector.connect).toHaveBeenLastCalledWith('usb-next', { transportType: 'usb' });
        const callsBefore = connector.call.mock.calls.length;
        expect(await adapter.installApp(bleOperation, 'Tron')).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.OperationEnded },
        });
        expect(connector.call).toHaveBeenCalledTimes(callsBefore);
        expect((await adapter.installApp(next.payload, 'Tron')).success).toBe(true);
        expect(connector.call).toHaveBeenLastCalledWith('usb-session', 'installApp', {
          appName: 'Tron',
        });
        await adapter.releaseOperation(next.payload);
      } finally {
        await adapter.dispose();
      }
    });

    it('does not reconnect a disconnected BLE operation over an available USB device', async () => {
      connector.searchDevices.mockResolvedValue([]);
      connector.connect.mockResolvedValue(
        ledgerSession('ble-session', { connectId: 'ble-known', connectionType: 'ble' })
      );
      try {
        const acquired = await adapter.acquireOperation('', {
          knownConnections: [{ transport: 'ble', connectId: 'ble-known' }],
        });
        if (!acquired.success) throw new Error('Fixture BLE acquisition failed');
        connector._emit('device-disconnect', { connectId: 'ble-known' });
        connector.searchDevices.mockResolvedValue([
          { connectId: 'usb-next', connectionType: 'usb', name: 'Ledger USB' },
        ]);
        const previousScans = connector.searchDevices.mock.calls.length;
        expect(await adapter.installApp(acquired.payload, 'Tron')).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.OperationEnded },
        });
        expect(connector.searchDevices).toHaveBeenCalledTimes(previousScans);
        expect(connector.connect).toHaveBeenCalledTimes(1);
        expect(connector.call).not.toHaveBeenCalled();
      } finally {
        await adapter.dispose();
      }
    });
  });

  it.each([
    ['usb', undefined],
    ['usb', 'dev-1'],
    ['ble', undefined],
    ['ble', 'dev-1'],
  ] as const)(
    'rejects a late explicit connection after cancellation (%s, %s)',
    async (transport, target) => {
      Object.defineProperty(connector, 'connectionType', { value: transport });
      const connect = holdConnect();
      const pending = adapter.connectDevice('dev-1');
      await connect.started;
      adapter.cancel(target);
      connect.finish(ledgerSession('late-session', { connectionType: transport }));
      const result = await pending;
      try {
        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.UserAborted },
        });
        expect(connector.disconnect).toHaveBeenCalledWith('late-session');
        expect(connector.callImpl).not.toHaveBeenCalled();
        const retry = await adapter.connectDevice('dev-1');
        expect(retry.success).toBe(true);
        if (retry.success) await adapter.releaseOperation(retry.payload);
      } finally {
        await adapter.dispose();
      }
    }
  );

  it.each([undefined, 'dev-1'])(
    'does not connect after cancelled permission is granted late (%s)',
    async target => {
      await adapter.dispose();
      adapter = new LedgerAdapter(connector);
      let permissionRequested!: () => void;
      const requested = new Promise<void>(resolve => {
        permissionRequested = resolve;
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, permissionRequested);
      const pending = adapter.connectDevice('dev-1');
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
  function acknowledgeBindings(saved = true): jest.Mock {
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

  /** Answer every device picker with dev-1; the mock records each request payload. */
  function pickDevice(): jest.Mock {
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      select(event.payload);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, sdkConnectId: 'dev-1' },
      });
    });
    return select;
  }

  async function connectOperation(): Promise<string> {
    const connected = await adapter.connectDevice('dev-1');
    if (!connected.success) throw new Error('Fixture connect failed');
    return connected.payload;
  }

  /** Hold the next connector.connect open until the test finishes it. */
  function holdConnect() {
    let finish!: (session: ConnectorSession) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    (connector.connect as jest.Mock).mockImplementationOnce(() => {
      markStarted();
      return new Promise<ConnectorSession>(resolve => {
        finish = resolve;
      });
    });
    return { started, finish: (session: ConnectorSession) => finish(session) };
  }

  /** Start a BTC account-100 read and wait for its high-index prompt. */
  async function openHighIndexPrompt(params?: { operationId?: string }) {
    const prompts: { payload: { operationId?: string } }[] = [];
    adapter.on(UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM, event => {
      prompts.push(event);
    });
    const pending = adapter.btcGetPublicKey('dev-1', '', {
      path: "m/84'/0'/100'",
      coin: 'btc',
      ...params,
    });
    await waitForCondition(() => prompts.length === 1);
    return { prompts, pending };
  }

  /** Pick dev-1 once the BLE picker has candidates; an empty first offer waits for the scan. */
  function selectDevOneWhenOffered(): void {
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      if (!event.payload.devices.length) return;
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, sdkConnectId: 'dev-1' },
      });
    });
  }

  it.each([true, false])(
    'manual BLE binding saves the picked device without reading its wallet (saved=%s)',
    async saved => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        if (!event.payload.devices.length) return;
        expect(event.payload.context).toMatchObject({ reason: 'manual-rebind' });
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { requestId: event.payload.requestId, sdkConnectId: 'dev-1' },
        });
      });
      let saveRequestId: string | undefined;
      adapter.on(UI_REQUEST.REQUEST_SAVE_DEVICE_BINDING, event => {
        expect(event.payload.identity).toBeUndefined();
        expect(event.payload.connection).toEqual({ transport: 'ble', connectId: 'dev-1' });
        expect(event.payload.extra).toEqual({ dbDeviceId: 'db-ledger' });
        saveRequestId = event.payload.requestId;
      });
      const pending = adapter.bindBleDevice({ extra: { dbDeviceId: 'db-ledger' } });
      await waitForCondition(() => Boolean(saveRequestId));
      expect(saveRequestId).toBeDefined();
      expect(connector.callImpl).not.toHaveBeenCalled();
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SAVE_DEVICE_BINDING,
        payload: { requestId: saveRequestId, saved },
      });
      expect((await pending).success).toBe(saved);
      expect(connector.disconnect).toHaveBeenCalledTimes(saved ? 0 : 1);
    }
  );

  it.each([true, false])(
    'manual BLE binding with a recorded wallet saves only a matching device (match=%s)',
    async match => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      selectDevOneWhenOffered();
      const save = acknowledgeBindings();
      const fingerprint = deriveDeviceFingerprint('original-wallet');
      connector.callImpl.mockResolvedValue({
        address: match ? 'original-wallet' : 'different-wallet',
      });
      const result = await adapter.bindBleDevice({
        identity: { vendor: 'ledger', type: 'chainFingerprint', chain: 'evm', value: fingerprint },
        extra: { dbDeviceId: 'db-ledger' },
      });
      if (match) {
        expect(result.success).toBe(true);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][0].identity).toEqual({
          vendor: 'ledger',
          type: 'chainFingerprint',
          chain: 'evm',
          value: fingerprint,
        });
      } else {
        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(save).not.toHaveBeenCalled();
        expect(connector.disconnect).toHaveBeenCalledTimes(1);
      }
    }
  );

  describe('manual BLE binding across recorded chains', () => {
    const evmIdentity = {
      vendor: 'ledger' as const,
      type: 'chainFingerprint' as const,
      chain: 'evm' as const,
      value: deriveDeviceFingerprint('original-wallet'),
    };
    const btcIdentity = {
      vendor: 'ledger' as const,
      type: 'chainFingerprint' as const,
      chain: 'btc' as const,
      value: '73c5da0a',
    };
    const ethereumMissing = () =>
      Object.assign(new Error('Failed to open "Ethereum"'), {
        _tag: 'OpenAppCommandError',
        errorCode: '6807',
        statusCode: '6807',
        appName: 'Ethereum',
      });
    const methodsCalled = () => connector.callImpl.mock.calls.map((c: unknown[]) => c[1]);

    beforeEach(() => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      selectDevOneWhenOffered();
    });

    it('checks the next recorded chain when the first app is missing', async () => {
      const save = acknowledgeBindings();
      const installPrompt = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, installPrompt);
      connector.callImpl.mockImplementation(async (_sid: string, method: string) => {
        if (method === 'evmGetAddress') throw ethereumMissing();
        return { masterFingerprint: '73c5da0a' };
      });

      const result = await adapter.bindBleDevice({
        identity: evmIdentity,
        fallbackIdentities: [btcIdentity],
        extra: { dbDeviceId: 'db-ledger' },
      });

      expect(result.success).toBe(true);
      expect(methodsCalled()).toEqual(['evmGetAddress', 'btcGetMasterFingerprint']);
      expect(installPrompt).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0].identity).toEqual(btcIdentity);
    });

    it('stops at a mismatch without trying the next chain', async () => {
      const save = acknowledgeBindings();
      connector.callImpl.mockResolvedValue({ address: 'different-wallet' });

      const result = await adapter.bindBleDevice({
        identity: evmIdentity,
        fallbackIdentities: [btcIdentity],
        extra: { dbDeviceId: 'db-ledger' },
      });

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceMismatch },
      });
      expect(methodsCalled()).toEqual(['evmGetAddress']);
      expect(save).not.toHaveBeenCalled();
    });

    it('offers to install the first chain app when every recorded app is missing', async () => {
      acknowledgeBindings();
      let requestedAppName: string | undefined;
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, evt => {
        requestedAppName = (evt as { payload: { appName: string } }).payload.appName;
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: false },
        });
      });
      connector.callImpl.mockImplementation(async (_sid: string, method: string) => {
        if (method === 'evmGetAddress') throw ethereumMissing();
        throw Object.assign(new Error('Failed to open "Bitcoin"'), {
          _tag: 'OpenAppCommandError',
          errorCode: '6807',
          statusCode: '6807',
          appName: 'Bitcoin',
        });
      });

      const result = await adapter.bindBleDevice({
        identity: evmIdentity,
        fallbackIdentities: [btcIdentity],
        extra: { dbDeviceId: 'db-ledger' },
      });

      expect(result.success).toBe(false);
      expect(requestedAppName).toBe('Ethereum');
      expect(methodsCalled()).toEqual([
        'evmGetAddress',
        'btcGetMasterFingerprint',
        'evmGetAddress',
      ]);
    });
  });

  it('drops the picked device when a manual binding is cancelled while saving', async () => {
    Object.defineProperty(connector, 'connectionType', { value: 'ble' });
    selectDevOneWhenOffered();
    let saveRequested = false;
    adapter.on(UI_REQUEST.REQUEST_SAVE_DEVICE_BINDING, () => {
      saveRequested = true;
    });
    const pending = adapter.bindBleDevice({ extra: { dbDeviceId: 'db-ledger' } });
    await waitForCondition(() => saveRequested);
    expect(saveRequested).toBe(true);
    adapter.cancel();
    expect((await pending).success).toBe(false);
    await waitForCondition(() => connector.disconnect.mock.calls.length > 0);
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
    expect(connector.callImpl).not.toHaveBeenCalled();
  });

  it('keeps checking a USB session after a cancelled BLE rebind', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
      options?.transportType === 'usb'
        ? [{ connectId: 'dev-1', deviceId: 'dev-1', name: 'Nano X', connectionType: 'usb' }]
        : []
    );
    connector.callImpl.mockResolvedValue({ address: 'usb-wallet' });
    const params = { path: "m/44'/60'/0'/0/0", knownConnections: [] };
    expect(
      (await adapter.evmGetAddress('', deriveDeviceFingerprint('usb-wallet'), params)).success
    ).toBe(true);
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
        payload: { requestId: event.payload.requestId, cancelled: true },
      });
    });
    expect((await adapter.bindBleDevice({ extra: { dbDeviceId: 'db-ledger' } })).success).toBe(
      false
    );

    const result = await adapter.evmGetAddress(
      '',
      deriveDeviceFingerprint('another-wallet'),
      params
    );

    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceMismatch },
    });
  });

  it('does not fall back to BLE for a wallet the host marks USB-only', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockResolvedValue([]);
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    const result = await adapter.evmGetAddress('', 'expected-wallet', {
      path: "m/44'/60'/0'/0/0",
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
      connector.searchDevices.mock.calls.some(([options]) => options?.transportType === 'ble')
    ).toBe(false);
  });

  it('keeps a BLE-only binding picker off a plugged USB Ledger', async () => {
    Object.defineProperty(connector, 'connectionType', { value: 'ble' });
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
      options?.transportType === 'usb'
        ? [{ connectId: 'usb-1', deviceId: 'usb-1', name: 'Nano X', connectionType: 'usb' }]
        : []
    );
    const permissions: unknown[] = [];
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, event => {
      permissions.push(event.payload.transportType);
    });
    const selections: string[] = [];
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
      selections.push(event.payload.requestId);
    });

    const pending = adapter.acquireOperation('', {
      supportedTransports: ['ble'],
      knownConnections: [],
    });
    await waitForCondition(() => selections.length > 0);
    expect(selections.length).toBeGreaterThan(0);
    // Past the picker's first rescan, which is where USB used to be connected without a pick.
    expect((await settleWithin(pending, 50)).settled).toBe(false);

    adapter.uiResponse({
      type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
      payload: { requestId: selections[0], cancelled: true },
    });
    expect(await settleWithin(pending)).toEqual({
      settled: true,
      value: {
        success: false,
        payload: expect.objectContaining({ code: HardwareErrorCode.UserAborted }),
      },
    });
    expect(
      connector.searchDevices.mock.calls.some(([options]) => options?.transportType === 'usb')
    ).toBe(false);
    expect(connector.connect).not.toHaveBeenCalled();
    expect(permissions).not.toContain('hid');
    expect(permissions).not.toContain('usb');
  });

  it.each([
    ['without a wallet check', '', false],
    ['with a wallet check', 'expected-wallet', true],
  ])(
    'uses the plugged USB Ledger for a stale target only when the call checks the wallet (%s)',
    async (_name, deviceId, fallsBack) => {
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        options?.transportType === 'usb'
          ? [{ connectId: 'dev-B', deviceId: 'dev-B', name: 'Nano X', model: 'nanoX' }]
          : []
      );

      await adapter.evmGetAddress('stale-usb-A', deviceId, { path: "m/44'/60'/0'/0/0" });

      expect(connector.connect.mock.calls.some(([connectId]) => connectId === 'dev-B')).toBe(
        fallsBack
      );
    }
  );

  it('lists the apps on the plugged USB Ledger when the named Bluetooth one is not connected', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
      options?.transportType === 'usb'
        ? [{ connectId: 'usb-B', deviceId: 'usb-B', name: 'Ledger Stax', model: 'stax' }]
        : []
    );
    connector.callImpl.mockResolvedValue(['Ethereum']);
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);

    const result = await adapter.listInstalledNames('ble-A');

    expect(result).toEqual({ success: true, payload: ['Ethereum'] });
    expect(connector.connect).toHaveBeenCalledWith('usb-B', { transportType: 'usb' });
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    [true, true],
    [true, false],
    [false, false],
  ])(
    'asks permission for the selected USB Ledger instead of the stale BLE target (USB granted=%s, device granted=%s)',
    async (usbGranted, deviceGranted) => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        options?.transportType === 'usb'
          ? [{ connectId: 'usb-B', deviceId: 'usb-B', name: 'Ledger Stax', connectionType: 'usb' }]
          : []
      );
      connector.connect.mockResolvedValue(ledgerSession('usb-session', { connectId: 'usb-B' }));
      connector.callImpl.mockResolvedValue(['Ethereum']);
      (
        adapter as unknown as { emitter: { removeAllListeners(event: string): void } }
      ).emitter.removeAllListeners(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
      const permissions: { transportType: string; connectId?: string }[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, event => {
        permissions.push(event.payload);
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: {
            granted:
              event.payload.transportType !== 'ble' &&
              usbGranted &&
              (!event.payload.connectId || deviceGranted),
          },
        });
      });

      const result = await adapter.listInstalledNames('ble-A');

      expect(permissions.every(permission => permission.transportType === 'hid')).toBe(true);
      if (usbGranted && deviceGranted) {
        expect(result).toEqual({ success: true, payload: ['Ethereum'] });
        expect(permissions).toContainEqual(
          expect.objectContaining({
            transportType: 'hid',
            connectId: 'usb-B',
          })
        );
        expect(connector.connect).toHaveBeenCalledWith('usb-B', { transportType: 'usb' });
        expect(connector.call).toHaveBeenCalledWith('usb-session', 'listInstalledNames', {});
      } else {
        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DevicePermissionDenied },
        });
        expect(connector.connect).not.toHaveBeenCalled();
        expect(connector.call).not.toHaveBeenCalled();
      }
    }
  );

  it('still requires BLE permission when app management reuses an active BLE session', async () => {
    Object.defineProperty(connector, 'connectionType', { value: 'ble' });
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.connect.mockResolvedValue(
      ledgerSession('ble-session', { connectId: 'ble-A', connectionType: 'ble' })
    );
    await expect(adapter.connectDevice('ble-A')).resolves.toMatchObject({ success: true });
    (
      adapter as unknown as { emitter: { removeAllListeners(event: string): void } }
    ).emitter.removeAllListeners(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
    const permissions: { transportType: string; connectId?: string }[] = [];
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, event => {
      permissions.push(event.payload);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: false },
      });
    });

    await expect(adapter.listInstalledNames('ble-A')).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DevicePermissionDenied },
    });
    expect(permissions).toEqual([
      expect.objectContaining({ transportType: 'ble', connectId: 'ble-A' }),
    ]);
    expect(connector.searchDevices).not.toHaveBeenCalled();
    expect(connector.call).not.toHaveBeenCalled();
  });

  it('does not select BLE for a legacy target when the caller disallows selection', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockResolvedValue([]);
    const select = jest.fn();
    adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, select);
    const result = await adapter.evmGetAddress('old-ble-id', 'expected-wallet', {
      path: "m/44'/60'/0'/0/0",
      allowDeviceSelection: false,
    });
    expect(result).toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceNotFound },
    });
    expect(select).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
  });

  it.each(['empty', 'legacy', 'operation'])(
    'keeps a verified connection when the host could not save its binding (%s)',
    async targetKind => {
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        options?.transportType === 'usb'
          ? []
          : [
              {
                connectId: 'dev-1',
                deviceId: 'dev-1',
                name: 'Nano X',
                model: 'nanoX',
                connectionType: 'ble',
              },
            ]
      );
      connector.callImpl.mockResolvedValue({ address: 'original-wallet' });
      const save = acknowledgeBindings(false);
      selectDevOneWhenOffered();
      let target = targetKind === 'legacy' ? 'previous-usb-id' : '';
      if (targetKind === 'operation') {
        const acquired = await adapter.acquireOperation('', { knownConnections: [] });
        if (!acquired.success) throw new Error('Fixture acquire failed');
        target = acquired.payload;
      }
      const params = { path: "m/44'/60'/0'/0/1", knownConnections: [] };
      const fingerprint = deriveDeviceFingerprint('original-wallet');
      // The binding is offered when the device is picked; a host that could
      // not store it leaves the work untouched.
      expect((await adapter.evmGetAddress(target, fingerprint, params)).success).toBe(true);
      expect((await adapter.evmGetAddress(target, fingerprint, params)).success).toBe(true);
      // Asked once for this connection, not once per call: re-offering it on
      // an already-up link would just be nagging. The next connection starts fresh.
      expect(save).toHaveBeenCalledTimes(1);
      // A picked connection is not thrown away over the host's bookkeeping.
      expect(connector.disconnect).not.toHaveBeenCalled();
    }
  );

  it('should have vendor set to "ledger"', () => {
    expect(adapter.vendor).toBe('ledger');
  });

  it.each([true, false])(
    'uses BLE only after an empty USB discovery (USB present=%s)',
    async usbPresent => {
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) =>
        options?.transportType === 'usb' && usbPresent
          ? [{ connectId: 'dev-1', deviceId: 'dev-1', name: 'Ledger', connectionType: 'usb' }]
          : []
      );
      connector.connect.mockResolvedValue(
        ledgerSession('session-abc', { connectionType: usbPresent ? 'usb' : 'ble' })
      );
      connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
      const picker = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, picker);
      const result = await adapter.evmGetAddress('', deriveDeviceFingerprint(EVM_ADDR), {
        path: "m/44'/60'/0'/0/0",
        knownConnections: [{ transport: 'ble', connectId: 'dev-1' }],
      });
      expect(result.success).toBe(true);
      expect(connector.searchDevices).toHaveBeenCalledTimes(1);
      expect(connector.searchDevices).toHaveBeenCalledWith({
        transportType: 'usb',
        waitForAll: undefined,
      });
      expect(connector.connect).toHaveBeenCalledWith('dev-1', {
        transportType: usbPresent ? 'usb' : 'ble',
      });
      expect(picker).not.toHaveBeenCalled();
    }
  );

  it.each(['match', 'mismatch', 'business-disconnect'])(
    'returns to USB during automatic BLE discovery without bypassing business guards (%s)',
    async outcome => {
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      let usbPresent = false;
      connector.searchDevices.mockImplementation(
        async (options?: ConnectorSearchDevicesOptions) => {
          if (options?.transportType === 'usb') {
            return usbPresent
              ? [{ connectId: 'dev-1', connectionType: 'usb', name: 'Ledger USB' }]
              : [];
          }
          return [{ connectId: 'ble-1', connectionType: 'ble', name: 'Ledger BLE' }];
        }
      );
      connector.callImpl.mockResolvedValue({
        address: outcome === 'mismatch' ? 'different-wallet' : 'original-wallet',
      });
      if (outcome === 'business-disconnect') {
        connector.callImpl
          .mockResolvedValueOnce({ address: 'original-wallet' })
          .mockRejectedValueOnce(
            Object.assign(new Error('USB disconnected during business call'), {
              code: HardwareErrorCode.DeviceDisconnected,
            })
          );
      }
      const save = acknowledgeBindings();
      const status = jest.fn();
      adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, () => {
        usbPresent = true;
      });
      let settled = false;
      const pending = adapter
        .evmGetAddress('dev-1', deriveDeviceFingerprint('original-wallet'), {
          path: "m/44'/60'/0'/0/1",
          knownConnections: [{ transport: 'usb', connectId: 'dev-1' }],
        })
        .finally(() => {
          settled = true;
        });
      await waitForCondition(() => settled);
      if (!settled) adapter.cancel();
      const result = await pending;
      expect(result.success).toBe(outcome === 'match');
      if (outcome === 'mismatch')
        expect(result).toMatchObject({ payload: { code: HardwareErrorCode.DeviceMismatch } });
      expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'usb' });
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith({
        type: UI_REQUEST.DEVICE_BINDING_STATUS,
        payload: { selectionRequestId: expect.any(String), status: 'cancelled' },
      });
      expect(connector.callImpl).toHaveBeenCalledTimes(outcome === 'mismatch' ? 1 : 2);
    }
  );

  it('keeps a manual BLE rebind in BLE discovery even when USB is available', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) => [
      {
        connectId: options?.transportType === 'usb' ? 'usb-other' : 'dev-1',
        connectionType: options?.transportType === 'usb' ? 'usb' : 'ble',
        name: 'Ledger',
      },
    ]);
    connector.callImpl.mockResolvedValue({ address: 'original-wallet' });
    const save = acknowledgeBindings();
    selectDevOneWhenOffered();
    const result = await adapter.bindBleDevice({
      identity: {
        vendor: 'ledger',
        type: 'chainFingerprint',
        chain: 'evm',
        value: deriveDeviceFingerprint('original-wallet'),
      },
    });
    expect(result.success).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(
      connector.searchDevices.mock.calls.every(([options]) => options?.transportType === 'ble')
    ).toBe(true);
    expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'ble' });
  });

  it('does not use BLE when USB discovery fails', async () => {
    Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
    connector.searchDevices.mockRejectedValue(new Error('USB permission denied'));
    const result = await adapter.evmGetAddress('', 'expected-fingerprint', {
      path: "m/44'/60'/0'/0/0",
      knownConnections: [{ transport: 'ble', connectId: 'dev-1' }],
    });
    expect(result.success).toBe(false);
    expect(connector.searchDevices).toHaveBeenCalledTimes(1);
    expect(connector.connect).not.toHaveBeenCalled();
  });

  it('does not let a cancelled scan select or connect for a newer acquire', async () => {
    Object.defineProperty(connector, 'connectionType', { value: 'ble' });
    let finishOldScan!: (devices: ConnectorDevice[]) => void;
    let finishNewScan!: (devices: ConnectorDevice[]) => void;
    connector.searchDevices
      .mockReturnValueOnce(
        new Promise<ConnectorDevice[]>(resolve => {
          finishOldScan = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<ConnectorDevice[]>(resolve => {
          finishNewScan = resolve;
        })
      );
    const select = pickDevice();
    const oldOperation = adapter.acquireOperation('', { extra: { dbDeviceId: 'old' } });
    await waitForCondition(() => connector.searchDevices.mock.calls.length === 1);
    adapter.cancel();
    await expect(oldOperation).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.UserAborted },
    });
    const newOperation = adapter.acquireOperation('', { extra: { dbDeviceId: 'new' } });
    await waitForCondition(() => connector.searchDevices.mock.calls.length === 2);
    const devices: ConnectorDevice[] = [
      { connectId: 'dev-1', deviceId: 'dev-1', name: 'Nano X', model: 'nanoX' },
    ];
    finishOldScan(devices);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(select).not.toHaveBeenCalled();
    expect(connector.connect).not.toHaveBeenCalled();
    finishNewScan(devices);
    const result = await newOperation;
    expect(result.success).toBe(true);
    expect(select.mock.calls.map(([payload]) => payload.extra)).toEqual([{ dbDeviceId: 'new' }]);
    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.callImpl).not.toHaveBeenCalled();
    if (result.success) await adapter.releaseOperation(result.payload);
  });

  it.each(['known-ble', 'stale-ble', 'unbound-ble', 'targeted-usb'])(
    'acquires and pins an operation target without probing the wallet (%s)',
    async scenario => {
      acknowledgeBindings();
      const isBle = scenario !== 'targeted-usb';
      if (isBle) Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      connector.searchDevices.mockResolvedValue([
        {
          connectId: 'other-device',
          deviceId: 'other-device',
          name: 'Other Ledger',
          model: 'nanoX',
        },
        { connectId: 'dev-1', deviceId: 'dev-1', name: 'Nano X', model: 'nanoX' },
      ]);
      if (scenario === 'stale-ble') {
        connector.connect.mockRejectedValueOnce(
          Object.assign(new Error('No longer advertising'), {
            _tag: ERROR_TAG.DeviceNotAdvertising,
          })
        );
      }
      const select = pickDevice();
      const acquired = await adapter.acquireOperation('', {
        knownConnections:
          scenario === 'unbound-ble'
            ? []
            : [
                {
                  transport: isBle ? 'ble' : 'usb',
                  connectId: scenario === 'stale-ble' ? 'old-ble' : 'dev-1',
                },
              ],
        extra: { dbDeviceId: 'ledger-db' },
      });
      expect(acquired.success).toBe(scenario !== 'stale-ble');
      expect(select).toHaveBeenCalledTimes(scenario === 'unbound-ble' ? 1 : 0);
      expect(connector.connect).toHaveBeenLastCalledWith(
        scenario === 'stale-ble' ? 'old-ble' : 'dev-1'
      );
      expect(connector.connect).not.toHaveBeenCalledWith('other-device');
      expect(connector.callImpl).not.toHaveBeenCalled();
      if (scenario === 'known-ble') expect(connector.searchDevices).not.toHaveBeenCalled();
      if (acquired.success) {
        connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
        const result = await adapter.evmGetAddress(
          acquired.payload,
          deriveDeviceFingerprint(EVM_ADDR),
          { path: "m/44'/60'/0'/0/0" }
        );
        expect(result.success).toBe(true);
        expect(connector.callImpl).toHaveBeenCalledTimes(2);
        await adapter.releaseOperation(acquired.payload);
      }
    }
  );

  describe('operation BLE binding', () => {
    async function acquireBinding() {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      pickDevice();
      return adapter.acquireOperation('', {
        knownConnections: [],
        extra: { dbDeviceId: 'binding-record' },
      });
    }

    it.each([true, false])(
      'saves the pick once its first call passes the wallet check (saved=%s)',
      async saved => {
        const save = acknowledgeBindings(saved);
        const acquired = await acquireBinding();
        if (!acquired.success) throw new Error('Expected acquisition to succeed');
        expect(save).not.toHaveBeenCalled();
        connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
        const fingerprint = deriveDeviceFingerprint(EVM_ADDR);
        const params = { path: "m/44'/60'/0'/0/0" };
        expect((await adapter.evmGetAddress(acquired.payload, fingerprint, params)).success).toBe(
          true
        );
        expect((await adapter.evmGetAddress(acquired.payload, fingerprint, params)).success).toBe(
          true
        );
        expect(save).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledWith({
          requestId: expect.any(String),
          selectionRequestId: expect.any(String),
          connection: { transport: 'ble', connectId: 'dev-1' },
          identity: {
            vendor: 'ledger',
            type: 'chainFingerprint',
            chain: 'evm',
            value: fingerprint,
          },
          extra: { dbDeviceId: 'binding-record' },
          operationId: acquired.payload,
        });
        await adapter.releaseOperation(acquired.payload);
      }
    );

    it('saves the pick on a first call with no wallet to check', async () => {
      const save = acknowledgeBindings();
      const acquired = await acquireBinding();
      if (!acquired.success) throw new Error('Expected acquisition to succeed');
      connector.callImpl.mockResolvedValue({ address: 'new-chain-address' });
      expect(
        (await adapter.evmGetAddress(acquired.payload, '', { path: "m/44'/60'/0'/0/0" })).success
      ).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0].identity).toBeUndefined();
      await adapter.releaseOperation(acquired.payload);
    });

    it('neither saves nor keeps a pick holding a different wallet', async () => {
      const save = acknowledgeBindings();
      const acquired = await acquireBinding();
      if (!acquired.success) throw new Error('Expected acquisition to succeed');
      connector.callImpl.mockResolvedValue({ address: 'other-wallet' });
      const result = await adapter.evmGetAddress(
        acquired.payload,
        deriveDeviceFingerprint(EVM_ADDR),
        { path: "m/44'/60'/0'/0/0" }
      );
      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceMismatch },
      });
      // The business call never runs on a different wallet.
      expect(connector.callImpl).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
    });

    it.each(['cancel', 'release'] as const)(
      'discards an unsaved pick on %s before any call',
      async action => {
        const save = acknowledgeBindings();
        const status = jest.fn();
        adapter.on(UI_REQUEST.DEVICE_BINDING_STATUS, status);
        const acquired = await acquireBinding();
        if (!acquired.success) throw new Error('Expected acquisition to succeed');
        if (action === 'cancel') adapter.cancel(acquired.payload);
        else await adapter.releaseOperation(acquired.payload);
        expect(status).toHaveBeenCalledWith({
          type: UI_REQUEST.DEVICE_BINDING_STATUS,
          payload: { selectionRequestId: expect.any(String), status: 'cancelled' },
        });
        expect(save).not.toHaveBeenCalled();
        if (action === 'cancel') await adapter.releaseOperation(acquired.payload);
      }
    );
  });

  it('routes genuine check through a short-lived relay and restores defaults', async () => {
    const relayUrl = 'wss://attestation.onekey.test/session/opaque-token';
    connector.callImpl.mockResolvedValueOnce({
      isGenuine: true,
      deviceId: 'ab'.repeat(32),
    });

    const result = await adapter.verifyDeviceAuthenticity('dev-1', {
      ledgerGenuineCheckWebSocketUrl: relayUrl,
    });

    expect(connector.configure).toHaveBeenNthCalledWith(1, {
      ledgerGenuineCheckWebSocketUrl: relayUrl,
    });
    expect(connector.callImpl).toHaveBeenCalledWith('session-abc', 'getDeviceGenuineCheck', {});
    expect(connector.configure).toHaveBeenNthCalledWith(2, {
      ledgerGenuineCheckWebSocketUrl: undefined,
    });
    expect(result).toMatchObject({
      success: true,
      payload: {
        vendor: 'ledger',
        verified: true,
        deviceId: 'ab'.repeat(32),
      },
    });
  });

  it('does not expose attacker-controlled identity fields when Ledger is not genuine', async () => {
    connector.callImpl.mockResolvedValueOnce({
      isGenuine: false,
      deviceId: 'ab'.repeat(32),
    });

    const result = await adapter.verifyDeviceAuthenticity('dev-1');

    expect(result).toEqual({
      success: true,
      payload: {
        vendor: 'ledger',
        verified: false,
      },
    });
  });

  it('resets the connector if restoring the official Ledger endpoint fails', async () => {
    const relayUrl = 'wss://attestation.onekey.test/session/opaque-token';
    connector.configure
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('offscreen bridge unavailable'));
    connector.callImpl.mockResolvedValueOnce({
      isGenuine: true,
      deviceId: 'ab'.repeat(32),
    });

    const result = await adapter.verifyDeviceAuthenticity('dev-1', {
      ledgerGenuineCheckWebSocketUrl: relayUrl,
    });

    expect(result.success).toBe(true);
    expect(connector.reset).toHaveBeenCalledTimes(1);
  });

  it('serializes complete one-shot Ledger relay lifecycles', async () => {
    const relayOne = 'wss://attestation.onekey.test/session/relay-one';
    const relayTwo = 'wss://attestation.onekey.test/session/relay-two';
    let resolveFirstCheck: (value: { isGenuine: boolean; deviceId: string }) => void = () =>
      undefined;
    connector.callImpl
      .mockReturnValueOnce(
        new Promise(resolve => {
          resolveFirstCheck = resolve;
        })
      )
      .mockResolvedValueOnce({
        isGenuine: true,
        deviceId: 'bb'.repeat(32),
      });

    const first = adapter.verifyDeviceAuthenticity('dev-1', {
      ledgerGenuineCheckWebSocketUrl: relayOne,
    });
    await waitForCondition(
      () =>
        connector.callImpl.mock.calls.filter(call => call[1] === 'getDeviceGenuineCheck').length ===
        1
    );
    const second = adapter.verifyDeviceAuthenticity('dev-1', {
      ledgerGenuineCheckWebSocketUrl: relayTwo,
    });
    await Promise.resolve();

    expect(connector.configure).toHaveBeenCalledTimes(1);
    expect(connector.configure).toHaveBeenLastCalledWith({
      ledgerGenuineCheckWebSocketUrl: relayOne,
    });

    resolveFirstCheck({
      isGenuine: true,
      deviceId: 'aa'.repeat(32),
    });
    await expect(first).resolves.toMatchObject({
      success: true,
      payload: { deviceId: 'aa'.repeat(32) },
    });
    await expect(second).resolves.toMatchObject({
      success: true,
      payload: { deviceId: 'bb'.repeat(32) },
    });

    expect(connector.configure.mock.calls).toEqual([
      [{ ledgerGenuineCheckWebSocketUrl: relayOne }],
      [{ ledgerGenuineCheckWebSocketUrl: undefined }],
      [{ ledgerGenuineCheckWebSocketUrl: relayTwo }],
      [{ ledgerGenuineCheckWebSocketUrl: undefined }],
    ]);
  });

  describe('searchDevices', () => {
    it('should return devices from connector', async () => {
      const devices = await adapter.searchDevices();
      expect(devices).toHaveLength(1);
      expect(devices[0]).toMatchObject({
        vendor: 'ledger',
        model: 'nanoX',
        deviceId: 'dev-1',
        connectId: 'dev-1',
        connectionType: 'usb',
      });
      expect(connector.searchDevices).toHaveBeenCalled();
    });

    it('marks BLE scan results as BLE when connectId is a transport id', async () => {
      (connector as unknown as { connectionType: string }).connectionType = 'ble';
      connector.searchDevices.mockResolvedValueOnce([
        {
          connectId: 'D5:75:7D:4B:51:E8',
          deviceId: 'D5:75:7D:4B:51:E8',
          name: 'Nano X 123',
          model: 'nanoX',
        } as ConnectorDevice,
      ]);

      const devices = await adapter.searchDevices();

      expect(devices[0]).toMatchObject({
        vendor: 'ledger',
        model: 'nanoX',
        deviceId: 'D5:75:7D:4B:51:E8',
        connectId: 'D5:75:7D:4B:51:E8',
        label: 'Nano X 123',
        connectionType: 'ble',
      });
    });
  });

  describe('wallet lifecycle', () => {
    it('returns device search targets without connecting', async () => {
      const targets = await adapter.searchDeviceTargets({ resetSession: true });

      expect(connector.searchDevices).toHaveBeenCalledTimes(1);
      expect(connector.connect).not.toHaveBeenCalled();
      expect(targets).toEqual([
        expect.objectContaining({
          searchTargetId: 'dev-1',
          searchTargetReusePolicy: 'current-discovery',
          vendor: 'ledger',
          connectionType: 'usb',
          kind: 'physical',
        }),
      ]);
    });

    it('connects an empty-id USB target and returns an operation id', async () => {
      connector.connect.mockResolvedValueOnce(
        ledgerSession('session-empty', { connectId: 'usb-path' })
      );

      const result = await adapter.connectDevice('');

      expect(connector.connect).toHaveBeenCalledWith('');
      expect(connector.call).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        payload: expect.any(String),
      });
      if (!result.success) return;
      expect(parseHardwareRuntimeId(result.payload)).toMatchObject({
        kind: 'operation',
        vendor: 'ledger',
      });

      connector._emit('device-disconnect', { connectId: 'usb-path' });
      const info = await adapter.getDeviceInfo(result.payload, '');
      expect(info.success).toBe(false);
      if (!info.success) {
        expect(info.payload.code).toBe(HardwareErrorCode.OperationEnded);
      }
    });

    it('fails an ended operation without searching or reconnecting', async () => {
      const operationId = await connectOperation();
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

    it('records the channel the operation actually runs on', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([
        { connectId: 'dev-1', deviceId: '', name: 'Ledger', connectionType: 'ble' },
      ]);
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });
      const connected = await bleAdapter.connectDevice('dev-1');
      expect(connected.success).toBe(true);
      if (!connected.success) return;

      // The mock connector's session snapshot says 'usb'; the operation has to
      // record the channel the adapter selected instead. The registry is not
      // public, and this is the value a later routing decision would read.
      const operations = (bleAdapter as unknown as { _operations: OperationRegistry })._operations;
      expect(operations.resolve(connected.payload).connectionType).toBe('ble');

      const usbConnected = await connectOperation();
      const usbOperations = (adapter as unknown as { _operations: OperationRegistry })._operations;
      expect(usbOperations.resolve(usbConnected).connectionType).toBe('usb');
    });

    it('retires an older operation before replacing its USB session', async () => {
      const first = await connectOperation();
      const second = await connectOperation();

      const oldInfo = await adapter.getDeviceInfo(first, '');
      expect(oldInfo.success).toBe(false);
      if (!oldInfo.success) {
        expect(oldInfo.payload.code).toBe(HardwareErrorCode.OperationEnded);
      }
      await expect(adapter.getDeviceInfo(second, '')).resolves.toEqual({
        success: true,
        payload: expect.objectContaining({ connectId: 'dev-1' }),
      });
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
    });

    it('does not disconnect the replacement when the retired operation ends late', async () => {
      connector.connect
        .mockResolvedValueOnce(ledgerSession('session-A'))
        .mockResolvedValueOnce(ledgerSession('session-B'));

      const first = await connectOperation();
      const second = await connectOperation();
      connector.callImpl.mockResolvedValueOnce({ address: '0xB', publicKey: '0xpk' });
      jest.clearAllMocks();

      await adapter.releaseOperation(first);
      const result = await adapter.evmGetAddress(second, '', {
        path: "m/44'/60'/0'/0/0",
        operationId: second,
      });

      expect(result.success).toBe(true);
      expect(connector.disconnect).not.toHaveBeenCalled();
      expect(connector.call).toHaveBeenCalledWith('session-B', 'evmGetAddress', expect.any(Object));
    });

    it.each([true, false])(
      'does not replay a pinned signing request or probe a replacement after a disconnect (event=%s)',
      async emitDisconnectEvent => {
        const expectedFingerprint = deriveDeviceFingerprint(EVM_ADDR);
        const operationId = await connectOperation();
        connector.callImpl
          .mockResolvedValueOnce({ address: EVM_ADDR })
          .mockImplementationOnce(() => {
            if (emitDisconnectEvent) connector._emit('device-disconnect', { connectId: 'dev-1' });
            return Promise.reject(
              Object.assign(new Error('disconnected'), {
                code: HardwareErrorCode.DeviceDisconnected,
                _tag: ERROR_TAG.DeviceDisconnected,
              })
            );
          })
          .mockResolvedValueOnce({ address: EVM_ADDR })
          .mockResolvedValueOnce({ signature: '0xSIGNED' });
        connector.searchDevices.mockResolvedValueOnce([
          { connectId: 'dev-new', deviceId: 'dev-new', name: 'Nano X', model: 'nanoX' },
        ]);
        connector.connect.mockResolvedValueOnce(
          ledgerSession('session-new', { connectId: 'dev-new' })
        );
        jest.clearAllMocks();

        const result = await adapter.evmSignMessage(operationId, expectedFingerprint, {
          path: "m/44'/60'/0'/0/0",
          message: 'Hello',
          operationId,
        });

        expect(result).toMatchObject({
          success: false,
          payload: {
            code: HardwareErrorCode.OperationEnded,
            recovery: { scope: 'unknown' },
            params: { operationMayHaveCompleted: true, method: 'evmSignMessage' },
          },
        });
        expect(connector.connect).not.toHaveBeenCalledWith('dev-new');
        expect(connector.call).not.toHaveBeenCalledWith(
          'session-new',
          'evmSignMessage',
          expect.anything()
        );
        expect((await adapter.getDeviceInfo(operationId, '')).success).toBe(false);
      }
    );

    it('ends a pinned operation after an APDU timeout without reconnecting', async () => {
      const operationId = await connectOperation();
      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('apdu timeout'), { _tag: 'SendApduTimeoutError' })
      );
      jest.clearAllMocks();

      const result = await adapter.evmGetAddress(operationId, '', {
        path: "m/44'/60'/0'/0/0",
        operationId,
      });

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.OperationEnded },
      });
      expect(connector.searchDevices).not.toHaveBeenCalled();
      expect(connector.connect).not.toHaveBeenCalled();
      expect(connector.callImpl).toHaveBeenCalledTimes(1);
      expect((await adapter.getDeviceInfo(operationId, '')).success).toBe(false);
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      await adapter.releaseOperation(operationId);
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('connectDevice / releaseOperation', () => {
    it('serializes concurrent connects instead of leaving two live sessions', async () => {
      // Both calls evict whatever session exists before connecting. Run them
      // together unserialized and each evicts before the other connects, so
      // the "one USB session" invariant quietly ends up with two.
      const [first, second] = await Promise.all([
        adapter.connectDevice('dev-1'),
        adapter.connectDevice('dev-1'),
      ]);
      const outcomes = [first, second];
      expect(outcomes.filter(result => result.success)).toHaveLength(1);
      const rejected = outcomes.find(result => !result.success);
      expect(rejected).toMatchObject({
        payload: { code: HardwareErrorCode.DeviceBusy },
      });
      expect(connector.connect).toHaveBeenCalledTimes(1);
    });

    it('ignores a cancel aimed at an operation that already ended', async () => {
      const stale = await connectOperation();
      await adapter.releaseOperation(stale);

      const live = await connectOperation();
      connector.cancel.mockClear();

      // "Cancel this one" must not decay into "cancel everything" when the one
      // it names is already gone: the operation running now is unrelated.
      adapter.cancel(stale);
      expect(connector.cancel).not.toHaveBeenCalled();

      const address = await adapter.evmGetAddress(live, '', {
        path: "m/44'/60'/0'/0/0",
      });
      expect(address.success).toBe(true);
      await adapter.releaseOperation(live);
    });

    it('should connect and return an operation id', async () => {
      const result = await adapter.connectDevice('dev-1');
      expect(result.success).toBe(true);
      if (result.success) {
        expect(parseHardwareRuntimeId(result.payload)).toMatchObject({
          kind: 'operation',
          vendor: 'ledger',
        });
      }
      expect(connector.connect).toHaveBeenCalledWith('dev-1');
    });

    it('should directly connect a BLE device when connectId is provided', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([]);
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await bleAdapter.connectDevice('dev-1');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(parseHardwareRuntimeId(result.payload)).toMatchObject({
          kind: 'operation',
          vendor: 'ledger',
        });
      }
      expect(bleConnector.searchDevices).not.toHaveBeenCalled();
      expect(bleConnector.connect).toHaveBeenCalledWith('dev-1');
    });

    it('should not auto-pick the first BLE device when connectId is empty', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([
        {
          connectId: 'A58F',
          deviceId: 'A58F',
          name: 'Leo',
          model: 'nanoX',
        } as ConnectorDevice,
        {
          connectId: '0738',
          deviceId: '0738',
          name: 'Andox',
          model: 'nanoX',
        } as ConnectorDevice,
      ]);
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await bleAdapter.connectDevice('');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceNotFound);
      }
      expect(bleConnector.searchDevices).not.toHaveBeenCalled();
      expect(bleConnector.connect).not.toHaveBeenCalled();
    });

    it('should disconnect without error', async () => {
      const operationId = await connectOperation();
      await expect(adapter.releaseOperation(operationId)).resolves.toBeUndefined();
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
    });

    it('releases a timed-out operation and keeps releaseOperation idempotent', async () => {
      const operationId = await connectOperation();

      const operations = (
        adapter as unknown as {
          _operations: {
            end(operationId: string, reason: 'timeout'): unknown;
          };
        }
      )._operations;
      operations.end(operationId, 'timeout');
      await new Promise(resolve => setImmediate(resolve));

      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      await expect(adapter.releaseOperation(operationId)).resolves.toBeUndefined();
    });

    it('releasing an operation cancels its unlock prompt and settles the locked call', async () => {
      connector.callImpl.mockRejectedValue(
        Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked })
      );
      const operationId = await connectOperation();
      const unlockPrompts: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, event => {
        unlockPrompts.push(event.payload);
      });
      const closeWindow = jest.fn();
      adapter.on(UI_REQUEST.CLOSE_UI_WINDOW, closeWindow);
      const ended: unknown[] = [];
      adapter.on(SDK.OPERATION_ENDED, event => {
        ended.push(event.payload);
      });

      const pending = adapter.evmGetAddress(operationId, '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
        operationId,
      });
      await waitForCondition(() => unlockPrompts.length === 1);
      expect(unlockPrompts).toEqual([expect.objectContaining({ operationId })]);

      const released = await settleWithin(adapter.releaseOperation(operationId));
      expect(released.settled).toBe(true);
      const result = await settleWithin(pending);
      // The unlock wait re-tags any cancellation of its prompt as UserAborted.
      expect(result).toEqual({
        settled: true,
        value: {
          success: false,
          payload: expect.objectContaining({ code: HardwareErrorCode.UserAborted }),
        },
      });
      expect(closeWindow).toHaveBeenCalled();
      expect(ended).toEqual([{ operationId, reason: 'explicit' }]);
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');

      // A late confirm has no prompt to land in and does not resume the call.
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
        payload: { confirmed: true },
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(connector.call).toHaveBeenCalledTimes(1);
    });

    it('releasing an operation drops its pending device action so the release and the device free up', async () => {
      const operationId = await connectOperation();
      // Stands in for a DMK action waiting on the device screen: only connector.cancel settles it.
      let dropAction: (() => void) | undefined;
      connector.callImpl.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            dropAction = () => reject(new Error('Device action cancelled'));
          })
      );
      (connector.cancel as jest.Mock).mockImplementation(async () => dropAction?.());

      const pending = adapter.evmSignTransaction(operationId, '', {
        path: "m/44'/60'/0'/0/0",
        serializedTx: '0x02c0',
        operationId,
      });
      await waitForCondition(() => dropAction !== undefined);

      expect((await settleWithin(adapter.releaseOperation(operationId))).settled).toBe(true);
      expect(connector.cancel).toHaveBeenCalledWith('session-abc');
      expect(await settleWithin(pending)).toEqual({
        settled: true,
        value: expect.objectContaining({ success: false }),
      });

      // The device is free again: a new operation's call is not refused as busy.
      connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
      const next = await connectOperation();
      await expect(
        adapter.evmGetAddress(next, '', { path: "m/44'/60'/0'/0/0", operationId: next })
      ).resolves.toMatchObject({ success: true });
    });

    it('releasing an already-released operation again leaves a reconnected call and its unlock prompt open', async () => {
      const first = await connectOperation();
      await adapter.releaseOperation(first);
      const second = await connectOperation();
      expect(second).not.toBe(first);
      connector.callImpl
        .mockRejectedValueOnce(
          Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked })
        )
        .mockResolvedValue({ address: EVM_ADDR });
      const unlockPrompts: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, event => {
        unlockPrompts.push(event.payload);
      });
      const closeWindow = jest.fn();
      adapter.on(UI_REQUEST.CLOSE_UI_WINDOW, closeWindow);

      // A raw-connectId call queues under the connectId the ended operation used to own.
      const pending = adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });
      await waitForCondition(() => unlockPrompts.length === 1);
      expect(unlockPrompts).toHaveLength(1);

      expect((await settleWithin(adapter.releaseOperation(first))).settled).toBe(true);
      expect((await settleWithin(pending, 20)).settled).toBe(false);
      expect(closeWindow).not.toHaveBeenCalled();

      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
        payload: { confirmed: true },
      });
      const result = await settleWithin(pending, 2000);
      expect(result).toEqual({
        settled: true,
        value: expect.objectContaining({
          success: true,
          payload: expect.objectContaining({ address: EVM_ADDR }),
        }),
      });
      expect(connector.callImpl).toHaveBeenCalledTimes(2);
      expect((await adapter.getDeviceInfo(second, '')).success).toBe(true);
      await adapter.releaseOperation(second);
    });

    it('releasing a live operation keeps the connection a raw-connectId call on it still needs', async () => {
      const operationId = await connectOperation();
      connector.callImpl
        .mockRejectedValueOnce(
          Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked })
        )
        .mockResolvedValue({ address: EVM_ADDR });
      const unlockPrompts: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, event => {
        unlockPrompts.push(event.payload);
      });

      const pending = adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });
      await waitForCondition(() => unlockPrompts.length === 1);

      expect((await settleWithin(adapter.releaseOperation(operationId))).settled).toBe(true);
      expect(connector.disconnect).not.toHaveBeenCalled();
      expect((await settleWithin(pending, 20)).settled).toBe(false);

      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
        payload: { confirmed: true },
      });
      expect(await settleWithin(pending, 2000)).toEqual({
        settled: true,
        value: expect.objectContaining({
          success: true,
          payload: expect.objectContaining({ address: EVM_ADDR }),
        }),
      });
      // The operation itself is over.
      await expect(adapter.getDeviceInfo(operationId, '')).resolves.toMatchObject({
        success: false,
      });
    });

    it('cancels the active job without terminating its operation', async () => {
      const operationId = await connectOperation();

      adapter.cancel(operationId);

      expect(connector.cancel).toHaveBeenCalledWith('session-abc');
      const info = await adapter.getDeviceInfo(operationId, '');
      expect(info.success).toBe(true);
      await adapter.releaseOperation(operationId);
    });
  });

  describe('evmGetAddress', () => {
    it('rejects a concurrent chain call with DeviceBusy instead of queueing it', async () => {
      let resolveFirstCall: (value: unknown) => void = () => {};
      connector.callImpl
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirstCall = resolve;
            })
        )
        .mockResolvedValueOnce({
          address: '0xSECOND',
          publicKey: '0xpk2',
        });

      await adapter.connectDevice('dev-1');

      const first = adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      await waitForCondition(() => connector.call.mock.calls.length === 1);
      expect(connector.call).toHaveBeenCalledTimes(1);

      const second = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/1",
        showOnDevice: false,
      });
      resolveFirstCall({ address: '0xFIRST', publicKey: '0xpk1' });

      const firstResult = await first;
      expect(firstResult.success).toBe(true);
      expect(second.success).toBe(false);
      if (!second.success) {
        expect(second.payload.code).toBe(HardwareErrorCode.DeviceBusy);
      }
      expect(connector.call).toHaveBeenCalledTimes(1);
    });

    it('should return address on success', async () => {
      connector.callImpl.mockResolvedValueOnce({
        address: '0xABCD',
        publicKey: '0xpk',
      });

      await adapter.connectDevice('dev-1');

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.address).toBe('0xABCD');
      }
    });

    it('should call connector with correct method and params', async () => {
      connector.callImpl.mockResolvedValueOnce({
        address: '0xABCD',
        publicKey: '0xpk',
      });

      await adapter.connectDevice('dev-1');
      await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: true,
        autoInstallApp: true,
        passphraseState: 'aabbccdd',
        useEmptyPassphrase: true,
      });

      expect(connector.call).toHaveBeenCalledWith('session-abc', 'evmGetAddress', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: true,
      });
    });
  });

  describe('evmSignMessage', () => {
    it('should return signature on success', async () => {
      connector.callImpl.mockResolvedValueOnce({
        signature: `0x${'aabb'.padStart(64, '0')}${'ccdd'.padStart(64, '0')}1c`,
      });

      await adapter.connectDevice('dev-1');
      const result = await adapter.evmSignMessage('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        message: 'Hello',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toMatch(/^0x/);
      }
    });
  });

  describe('evmSignTypedData', () => {
    it('should return signature on success with full mode', async () => {
      connector.callImpl.mockResolvedValueOnce({
        signature: `0x${'aabb'.padStart(64, '0')}${'ccdd'.padStart(64, '0')}1c`,
      });

      await adapter.connectDevice('dev-1');
      const result = await adapter.evmSignTypedData('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        mode: 'full',
        data: {
          domain: { name: 'Test' },
          types: { EIP712Domain: [{ name: 'name', type: 'string' }] },
          primaryType: 'EIP712Domain',
          message: {},
        },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toMatch(/^0x/);
      }
    });

    it('should reject hash mode', async () => {
      // Connector validates and throws for hash mode
      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('Ledger does not support hash-only EIP-712 signing.'), {
          code: HardwareErrorCode.MethodNotSupported,
        })
      );
      await adapter.connectDevice('dev-1');
      const result = await adapter.evmSignTypedData('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        mode: 'hash',
        domainSeparatorHash: '0xdomainhash',
        messageHash: '0xmsghash',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.MethodNotSupported);
      }
    });
  });

  describe('stuck-app (APDU 0x6901) retry', () => {
    // Stax-specific failure mode: the device returns 0x6901 when
    // OpenAppCommand lands during the post-CloseApp UI transition,
    // before the user can confirm. A short pause + single retry recovers.

    function makeStuckErr(): Error {
      return Object.assign(new Error('Ledger app is unresponsive'), {
        _tag: 'DeviceAppStuck',
        code: HardwareErrorCode.DeviceAppStuck,
      });
    }

    it.each([false, true])(
      'retries APDU 0x6901 once on the original session without reconnecting (pinned=%s)',
      async pinned => {
        connector.callImpl
          .mockRejectedValueOnce(makeStuckErr())
          .mockResolvedValueOnce({ address: '0xABCD', publicKey: '0xpk' });
        const operationId = await connectOperation();
        jest.clearAllMocks();

        const result = await adapter.evmGetAddress(pinned ? operationId : 'dev-1', '', {
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
          ...(pinned ? { operationId } : {}),
        });

        expect(result).toMatchObject({ success: true, payload: { address: '0xABCD' } });
        expect(connector.call).toHaveBeenCalledTimes(2);
        expect(connector.reset).not.toHaveBeenCalled();
        expect(connector.searchDevices).not.toHaveBeenCalled();
        expect(connector.connect).not.toHaveBeenCalled();
      }
    );

    it('surfaces the original DeviceAppStuck error after a second 0x6901', async () => {
      connector.callImpl
        .mockRejectedValueOnce(makeStuckErr())
        .mockRejectedValueOnce(makeStuckErr());

      await adapter.connectDevice('dev-1');

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceAppStuck);
      }
      expect(connector.call).toHaveBeenCalledTimes(2);
    });

    it('disconnects and ends a pinned operation when the 0x6901 retry times out', async () => {
      connector.callImpl
        .mockRejectedValueOnce(makeStuckErr())
        .mockRejectedValueOnce(
          Object.assign(new Error('apdu timeout'), { _tag: 'SendApduTimeoutError' })
        );
      const operationId = await connectOperation();
      jest.clearAllMocks();

      const result = await adapter.evmGetAddress(operationId, '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
        operationId,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.OperationEnded);
      }
      expect(connector.call).toHaveBeenCalledTimes(2);
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      expect((await adapter.getDeviceInfo(operationId, '')).success).toBe(false);
      expect(connector.searchDevices).not.toHaveBeenCalled();
      expect(connector.connect).not.toHaveBeenCalled();
      expect(connector.reset).not.toHaveBeenCalled();
    });

    it('marks an unsafe pinned operation ambiguous when its 0x6901 retry disconnects', async () => {
      const expectedFingerprint = deriveDeviceFingerprint(EVM_ADDR);
      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockRejectedValueOnce(makeStuckErr())
        .mockRejectedValueOnce(
          Object.assign(new Error('apdu timeout'), { _tag: 'SendApduTimeoutError' })
        );
      const operationId = await connectOperation();
      jest.clearAllMocks();

      const result = await adapter.evmSignMessage(operationId, expectedFingerprint, {
        path: "m/44'/60'/0'/0/0",
        message: 'Hello',
        operationId,
      });

      expect(result).toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.OperationEnded,
          recovery: { scope: 'unknown' },
          params: { operationMayHaveCompleted: true, method: 'evmSignMessage' },
        },
      });
      expect(connector.call).toHaveBeenCalledTimes(3);
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
    });

    it.each([
      ['unlocks on the first retry', true, 1, 2],
      ['stays locked (bounded)', false, 3, 4],
    ] as const)(
      'retries DeviceLocked on the same pinned session: %s',
      async (_label, unlocks, unlockPrompts, deviceCalls) => {
        const locked = Object.assign(new Error('Ledger is locked'), {
          code: HardwareErrorCode.DeviceLocked,
        });
        if (unlocks) {
          connector.callImpl
            .mockRejectedValueOnce(locked)
            .mockResolvedValueOnce({ address: '0xABCD', publicKey: '0xpk' });
        } else {
          connector.callImpl.mockRejectedValue(locked);
        }
        const operationId = await connectOperation();
        const unlockRequests = jest.fn();
        adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, () => {
          unlockRequests();
          adapter.uiResponse({
            type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
            payload: { confirmed: true },
          });
        });
        jest.clearAllMocks();

        const result = await adapter.evmGetAddress(operationId, '', {
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
          operationId,
        });

        expect(result.success).toBe(unlocks);
        if (!result.success) {
          expect(result.payload.code).toBe(HardwareErrorCode.DeviceLocked);
        }
        expect(unlockRequests).toHaveBeenCalledTimes(unlockPrompts);
        expect(connector.call).toHaveBeenCalledTimes(deviceCalls);
        expect(connector.call.mock.calls.every(([sessionId]) => sessionId === 'session-abc')).toBe(
          true
        );
        expect((await adapter.getDeviceInfo(operationId, '')).success).toBe(true);
        expect(connector.searchDevices).not.toHaveBeenCalled();
        expect(connector.connect).not.toHaveBeenCalled();
        expect(connector.reset).not.toHaveBeenCalled();
      }
    );

    it('does not retry for non-stuck errors', async () => {
      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('User rejected on device'), {
          _tag: 'UserRejected',
          code: HardwareErrorCode.UserRejected,
        })
      );

      await adapter.connectDevice('dev-1');

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      expect(connector.call).toHaveBeenCalledTimes(1);
    });
  });

  describe('Solana methods', () => {
    it('should return address for solGetAddress', async () => {
      connector.callImpl.mockResolvedValueOnce({ address: 'SoLAddr123', path: "m/44'/501'/0'" });

      await adapter.connectDevice('dev-1');
      const result = await adapter.solGetAddress('dev-1', '', { path: "m/44'/501'/0'" });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.address).toBe('SoLAddr123');
        expect(result.payload.path).toBe("m/44'/501'/0'");
      }
    });

    it('should return signature for solSignTransaction', async () => {
      connector.callImpl.mockResolvedValueOnce({ signature: 'solSig456' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.solSignTransaction('dev-1', '', {
        path: "m/44'/501'/0'",
        serializedTx: '0xdeadbeef',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toBe('solSig456');
      }
    });
  });

  describe('BTC methods', () => {
    it('btcGetAddress forwards params and returns address', async () => {
      connector.callImpl.mockResolvedValueOnce({ address: 'bc1qxyz', path: "m/84'/0'/0'" });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcGetAddress('dev-1', '', {
        path: "m/84'/0'/0'",
        coin: 'btc',
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.address).toBe('bc1qxyz');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetAddress',
        expect.objectContaining({ path: "m/84'/0'/0'", showOnDevice: false })
      );
    });

    it('btcGetPublicKey forwards params and returns xpub', async () => {
      connector.callImpl.mockResolvedValueOnce({ xpub: 'xpub6Abc', path: "m/84'/0'/0'" });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcGetPublicKey('dev-1', '', {
        path: "m/84'/0'/0'",
        coin: 'btc',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.xpub).toBe('xpub6Abc');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetPublicKey',
        expect.objectContaining({ path: "m/84'/0'/0'" })
      );
    });

    it.each([true, false])(
      'attributes a prompt only to its supplied operation (supplied=%s)',
      async supplied => {
        const operationId = await connectOperation();
        connector.callImpl.mockImplementation(
          () =>
            new Promise(() => {
              // Never settles: the prompt has to stay open.
            })
        );
        const { prompts, pending } = await openHighIndexPrompt(
          supplied ? { operationId } : undefined
        );
        expect(prompts[0].payload.operationId).toBe(supplied ? operationId : undefined);

        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        connector.cancel.mockClear();
        adapter.cancel(operationId);
        if (!supplied) {
          await new Promise(resolve => setImmediate(resolve));
          expect(settled).toBe(false);
          expect(connector.cancel).not.toHaveBeenCalled();
          adapter.cancel('dev-1');
        }
        expect((await pending).success).toBe(false);
      }
    );

    it('reaches nothing when the named connectId resolves to no operation', async () => {
      await connectOperation();
      connector.callImpl.mockImplementation(
        () =>
          new Promise(() => {
            // Never settles: the prompt has to stay open.
          })
      );
      const { pending } = await openHighIndexPrompt();
      let settled = false;
      void pending.then(() => {
        settled = true;
      });

      // Named but unresolvable: no job of that key, and no UI request it owns.
      // It must not decay into the untargeted form.
      adapter.cancel('dev-does-not-exist');
      await new Promise<void>(resolve => {
        setTimeout(resolve, 10);
      });
      expect(settled).toBe(false);

      adapter.cancel('dev-1');
      expect((await pending).success).toBe(false);
    });

    it('ends the prompt of a call cancelled by its connectId when no operation exists', async () => {
      const { pending } = await openHighIndexPrompt();

      adapter.cancel('dev-1');

      const settled = await Promise.race([
        pending.then(() => true),
        new Promise<boolean>(resolve => {
          setTimeout(() => resolve(false), 200);
        }),
      ]);
      expect(settled).toBe(true);
      await expect(pending).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });
    });

    it('rejects concurrent BTC high-index calls instead of queueing them', async () => {
      let resolveFirstCall: ((value: unknown) => void) | undefined;
      connector.callImpl.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstCall = resolve;
          })
      );
      await adapter.connectDevice('dev-1');

      const prompts: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM, event => {
        prompts.push(event);
      });

      const first = adapter.btcGetPublicKey('dev-1', '', {
        path: "m/84'/0'/100'",
        coin: 'btc',
      });
      const second = adapter.btcGetPublicKey('dev-1', '', {
        path: "m/84'/0'/101'",
        coin: 'btc',
      });

      await waitForCondition(() => prompts.length === 1);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_BTC_HIGH_INDEX_CONFIRM,
        payload: { confirmed: true },
      });

      await waitForCondition(() => connector.call.mock.calls.length === 1);
      expect(prompts).toHaveLength(1);
      expect(connector.call).toHaveBeenCalledTimes(1);
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetPublicKey',
        expect.objectContaining({ path: "m/84'/0'/100'", showOnDevice: true })
      );

      resolveFirstCall?.({ xpub: 'xpub6First' });
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(prompts).toHaveLength(1);
      expect(firstResult.success).toBe(true);
      expect(secondResult.success).toBe(false);
      if (!secondResult.success) {
        expect(secondResult.payload.code).toBe(HardwareErrorCode.DeviceBusy);
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetPublicKey',
        expect.objectContaining({ path: "m/84'/0'/100'", showOnDevice: true })
      );
      expect(connector.call).toHaveBeenCalledTimes(1);
    });

    it('rejects later device jobs while BTC high-index confirmation is pending', async () => {
      connector.callImpl.mockResolvedValueOnce({ xpub: 'xpub6High' });
      await adapter.connectDevice('dev-1');

      const prompts: unknown[] = [];
      adapter.on(UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM, event => {
        prompts.push(event);
      });

      const highIndex = adapter.btcGetPublicKey('dev-1', '', {
        path: "m/84'/0'/100'",
        coin: 'btc',
      });

      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(prompts).toHaveLength(1);
      expect(connector.call).not.toHaveBeenCalled();

      const signing = adapter.btcSignMessage('dev-1', '', {
        path: "m/84'/0'/0'/0/0",
        coin: 'btc',
        messageHex: '0x48656c6c6f',
      });

      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(connector.call).not.toHaveBeenCalled();

      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_BTC_HIGH_INDEX_CONFIRM,
        payload: { confirmed: true },
      });

      const [highIndexResult, signingResult] = await Promise.all([highIndex, signing]);

      expect(highIndexResult.success).toBe(true);
      expect(signingResult.success).toBe(false);
      if (!signingResult.success) {
        expect(signingResult.payload.code).toBe(HardwareErrorCode.DeviceBusy);
      }
      expect(connector.call).toHaveBeenNthCalledWith(
        1,
        'session-abc',
        'btcGetPublicKey',
        expect.objectContaining({ path: "m/84'/0'/100'", showOnDevice: true })
      );
      expect(connector.call).toHaveBeenCalledTimes(1);
    });

    it('btcSignTransaction forwards PSBT and returns serialized tx', async () => {
      connector.callImpl.mockResolvedValueOnce({ serializedTx: 'aabbcc' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcSignTransaction('dev-1', '', {
        path: "m/84'/0'/0'",
        coin: 'btc',
        psbt: '70736274ff0100',
        inputs: [],
        outputs: [],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.serializedTx).toBe('aabbcc');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcSignTransaction',
        expect.objectContaining({ psbt: '70736274ff0100' })
      );
    });

    it('btcSignPsbt forwards PSBT and returns signed PSBT', async () => {
      connector.callImpl.mockResolvedValueOnce({ signedPsbt: '70736274ff01signed' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcSignPsbt('dev-1', '', {
        path: "m/86'/0'/0'",
        coin: 'btc',
        psbt: '70736274ff0100',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signedPsbt).toBe('70736274ff01signed');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcSignPsbt',
        expect.objectContaining({ psbt: '70736274ff0100' })
      );
    });

    it('btcSignMessage forwards params and returns signature (address optional)', async () => {
      connector.callImpl.mockResolvedValueOnce({ signature: '1fabcd' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcSignMessage('dev-1', '', {
        path: "m/84'/0'/0'/0/0",
        coin: 'btc',
        messageHex: '0x48656c6c6f',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toBe('1fabcd');
        // address is optional — Ledger DMK does not return it
        expect(result.payload.address).toBeUndefined();
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcSignMessage',
        expect.any(Object)
      );
    });

    it('btcGetMasterFingerprint forwards to connector with no params', async () => {
      connector.callImpl.mockResolvedValueOnce({ masterFingerprint: 'deadbeef' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.btcGetMasterFingerprint('dev-1', '');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.masterFingerprint).toBe('deadbeef');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetMasterFingerprint',
        expect.any(Object)
      );
    });
  });

  describe('Tron methods', () => {
    it('tronGetAddress forwards params and returns address + publicKey', async () => {
      connector.callImpl.mockResolvedValueOnce({
        address: 'TRonAddr1',
        publicKey: '04pk',
        path: "m/44'/195'/0'/0/0",
      });

      await adapter.connectDevice('dev-1');
      const result = await adapter.tronGetAddress('dev-1', '', {
        path: "m/44'/195'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.address).toBe('TRonAddr1');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'tronGetAddress',
        expect.objectContaining({ path: "m/44'/195'/0'/0/0" })
      );
    });

    it('tronSignTransaction forwards rawTxHex (+ optional tokenSignatures) and returns signature', async () => {
      connector.callImpl.mockResolvedValueOnce({ signature: 'trxSig1' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.tronSignTransaction('dev-1', '', {
        path: "m/44'/195'/0'/0/0",
        rawTxHex: '0adeadbeef',
        tokenSignatures: ['tokenmeta1'],
      } as any);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toBe('trxSig1');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'tronSignTransaction',
        expect.objectContaining({
          rawTxHex: '0adeadbeef',
          tokenSignatures: ['tokenmeta1'],
        })
      );
    });

    it('tronSignMessage forwards messageHex and returns signature', async () => {
      connector.callImpl.mockResolvedValueOnce({ signature: 'trxMsgSig' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.tronSignMessage('dev-1', '', {
        path: "m/44'/195'/0'/0/0",
        messageHex: '0x48656c6c6f',
        messageType: 'V2',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.signature).toBe('trxMsgSig');
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'tronSignMessage',
        expect.objectContaining({ messageHex: '0x48656c6c6f' })
      );
    });

    it.each([['V1' as const], [undefined]])(
      'tronSignMessage refuses messageType %s without reaching the device',
      async messageType => {
        await adapter.connectDevice('dev-1');
        connector.call.mockClear();
        const result = await adapter.tronSignMessage('dev-1', '', {
          path: "m/44'/195'/0'/0/0",
          messageHex: '0x48656c6c6f',
          messageType,
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.payload.code).toBe(HardwareErrorCode.MethodNotSupported);
        }
        expect(connector.call).not.toHaveBeenCalled();
      }
    );

    it('tronGetAddress rejects before returning a target address when fingerprint mismatches', async () => {
      const expectedFingerprint = deriveDeviceFingerprint('TExpectedFingerprintAddress');
      connector.callImpl
        .mockResolvedValueOnce({ address: 'TActualFingerprintAddress' })
        .mockResolvedValueOnce({ address: 'TSHOULD_NOT_RETURN', publicKey: '0xpub' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.tronGetAddress('dev-1', expectedFingerprint, {
        path: "m/44'/195'/1'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceMismatch);
      }
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'tronGetAddress',
        expect.objectContaining({ path: "m/44'/195'/0'/0/0", showOnDevice: false })
      );
      expect(connector.call).not.toHaveBeenCalledWith(
        'session-abc',
        'tronGetAddress',
        expect.objectContaining({ path: "m/44'/195'/1'/0/0" })
      );
    });

    it('tronSignTransaction rejects before signing when fingerprint mismatches', async () => {
      const expectedFingerprint = deriveDeviceFingerprint('TExpectedFingerprintAddress');
      connector.callImpl
        .mockResolvedValueOnce({ address: 'TActualFingerprintAddress' })
        .mockResolvedValueOnce({ signature: 'SHOULD_NOT_SIGN' });

      await adapter.connectDevice('dev-1');
      const result = await adapter.tronSignTransaction('dev-1', expectedFingerprint, {
        path: "m/44'/195'/0'/0/0",
        rawTxHex: '0x0a02',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceMismatch);
      }
      expect(connector.call).not.toHaveBeenCalledWith(
        'session-abc',
        'tronSignTransaction',
        expect.any(Object)
      );
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
    });
  });

  it('keeps signing payloads and signatures out of the request and response logs', async () => {
    const logs: string[] = [];
    const stop = onSdkEvent(event => logs.push(event.message));
    try {
      await adapter.connectDevice('dev-1');
      connector.callImpl.mockResolvedValue({ signature: 'cafe-signature-bytes' });
      await adapter.evmSignMessage('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        messageHex: 'beef-message-payload',
      });
      expect(logs.some(message => message.includes('beef-message-payload'))).toBe(false);
      expect(logs.some(message => message.includes('cafe-signature-bytes'))).toBe(false);
      // The trace still shows what was signed where, as length and hash.
      const req = logs.find(m => m.includes('[REQ]') && m.includes('evmSignMessage'));
      expect(req).toContain(`"path":"m/44'/60'/0'/0/0"`);
      expect(req).toMatch(/"messageHex":"<str len=20 sha256=[0-9a-f]{16}>"/);
      const res = logs.find(m => m.includes('[RES]') && m.includes('evmSignMessage'));
      expect(res).toContain('"signature":"<signature len=20>"');
    } finally {
      stop();
    }
  });

  it('masks addresses, public keys and xpubs in the response logs', async () => {
    const xpub =
      'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz';
    const address = '0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b9f0e';
    const publicKey = `0x04${'ab'.repeat(64)}`;
    const logs: string[] = [];
    const stop = onSdkEvent(event => logs.push(event.message));
    try {
      await adapter.connectDevice('dev-1');
      connector.callImpl.mockResolvedValueOnce({ xpub, path: "m/84'/0'/0'" });
      await adapter.btcGetPublicKey('dev-1', '', { path: "m/84'/0'/0'", coin: 'btc' });
      connector.callImpl.mockResolvedValueOnce({ address, publicKey });
      await adapter.evmGetAddress('dev-1', '', { path: "m/44'/60'/0'/0/0", chainId: 1 });

      const text = logs.join('\n');
      expect(text).not.toContain(xpub.slice(0, 12));
      expect(text).not.toContain(address);
      expect(text).not.toContain(publicKey.slice(0, 20));
      expect(text).toContain(`"xpub":"xpub… len=${xpub.length}"`);
      expect(text).toContain('"address":"0x1a2b…9f0e"');
      expect(text).toContain(`"publicKey":"… len=${publicKey.length}"`);
      expect(text).toContain(`"path":"m/84'/0'/0'"`);
    } finally {
      stop();
    }
  });

  it('masks addresses and xpubs in the all-network response log', async () => {
    const xpub =
      'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz';
    const logs: string[] = [];
    const stop = onSdkEvent(event => logs.push(event.message));
    try {
      await adapter.connectDevice('dev-1');
      connector.callImpl.mockImplementation(async (_sid: string, method: string) => {
        if (method === 'btcGetPublicKey') return { xpub, path: "m/84'/0'/0'" };
        if (method === 'btcGetMasterFingerprint') return { masterFingerprint: '73c5da0a' };
        return { address: EVM_ADDR };
      });
      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
            deviceId: deriveDeviceFingerprint(EVM_ADDR),
          },
          {
            network: 'btc',
            methodName: 'btcGetPublicKey',
            path: "m/84'/0'/0'",
            coin: 'btc',
            deviceId: '73c5da0a',
          },
        ],
      });
      expect(result.success).toBe(true);

      const bundleRes = logs.find(
        m => m.includes('[RES]') && m.includes('"method":"allNetworkGetAddress"')
      );
      expect(bundleRes).toBeDefined();
      expect(bundleRes).toContain(`"path":"m/44'/60'/0'/0/0"`);
      expect(bundleRes).toContain('"address":"0x1111…1111"');
      expect(bundleRes).toContain(`"xpub":"xpub… len=${xpub.length}"`);
      const text = logs.join('\n');
      expect(text).not.toContain(EVM_ADDR);
      expect(text).not.toContain(xpub.slice(0, 12));
    } finally {
      stop();
    }
  });

  it('keeps Zcash viewing keys out of the response log', async () => {
    const logs: string[] = [];
    const stop = onSdkEvent(event => logs.push(event.message));
    try {
      await adapter.connectDevice('dev-1');
      connector.callImpl.mockResolvedValue({
        path: "m/32'/133'/0'",
        mode: 'ufvk',
        ufvk: 'uview1-secret-viewing-key',
      });
      const result = await adapter.zcashGetFullViewingKey('dev-1', '', {
        path: "m/32'/133'/0'",
        mode: 'ufvk',
      });
      expect(result).toMatchObject({
        success: true,
        payload: { ufvk: 'uview1-secret-viewing-key' },
      });
      expect(logs.some(message => message.includes('zcashGetFullViewingKey'))).toBe(true);
      expect(logs.some(message => message.includes('uview1-secret-viewing-key'))).toBe(false);
    } finally {
      stop();
    }
  });

  describe('cancel', () => {
    it('should delegate to connector.cancel', async () => {
      await adapter.connectDevice('dev-1');
      adapter.cancel('dev-1');
      expect(connector.cancel).toHaveBeenCalledWith('session-abc');
    });

    it('forwards the connect id to the connector while a connect is still in flight', async () => {
      const connect = holdConnect();
      const pending = adapter.connectDevice('dev-1');
      await connect.started;
      adapter.cancel();
      expect(connector.cancel).toHaveBeenCalledWith('dev-1');
      connect.finish(ledgerSession('late-session'));
      await pending;
    });

    it('a named cancel of the running call stops its shared auto-connect during discovery', async () => {
      const combined = createMockConnector();
      (combined as unknown as { availableTransports: string[] }).availableTransports = [
        'usb',
        'ble',
      ];
      const combinedAdapter = new LedgerAdapter(combined);
      combinedAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        combinedAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });
      // Discovery that never finishes on its own, like a scan waiting on the user.
      combined.searchDevices.mockReturnValueOnce(new Promise<ConnectorDevice[]>(() => undefined));
      combined.callImpl.mockResolvedValue({ address: EVM_ADDR });

      const first = combinedAdapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });
      await waitForCondition(() => combined.searchDevices.mock.calls.length === 1);
      combinedAdapter.cancel('dev-1');
      await expect(first).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });

      // The next call starts a fresh discovery instead of joining the cancelled one.
      const second = settleWithin(
        combinedAdapter.evmGetAddress('dev-1', '', {
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
        }),
        2000
      );
      expect(await second).toMatchObject({ settled: true, value: { success: true } });
      expect(combined.searchDevices.mock.calls.length).toBeGreaterThan(1);
    });

    it('a named cancel leaves another device that is still being connected alone', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([]);
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });
      (bleConnector.connect as jest.Mock).mockResolvedValueOnce(
        ledgerSession('session-a', { connectId: 'ble-a', connectionType: 'ble' })
      );
      const first = await bleAdapter.connectDevice('ble-a');
      if (!first.success) throw new Error('connectDevice failed');

      let finishPairing!: (session: ConnectorSession) => void;
      (bleConnector.connect as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<ConnectorSession>(resolve => {
            finishPairing = resolve;
          })
      );
      const second = bleAdapter.connectDevice('ble-b');
      await waitForCondition(() => finishPairing !== undefined);

      bleAdapter.cancel(first.payload);
      expect(bleConnector.cancel).not.toHaveBeenCalledWith('ble-b');

      finishPairing(ledgerSession('session-b', { connectId: 'ble-b', connectionType: 'ble' }));
      await expect(second).resolves.toMatchObject({ success: true });

      // Naming the device being connected still reaches its pairing.
      let abortPairing: (() => void) | undefined;
      (bleConnector.connect as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<ConnectorSession>((_resolve, reject) => {
            abortPairing = () => reject(new Error('Pairing cancelled'));
          })
      );
      (bleConnector.cancel as jest.Mock).mockImplementation(async (id: string) => {
        if (id === 'ble-c') abortPairing?.();
      });
      const third = bleAdapter.connectDevice('ble-c');
      await waitForCondition(() =>
        (bleConnector.connect as jest.Mock).mock.calls.some(([id]) => id === 'ble-c')
      );
      bleAdapter.cancel('ble-c');
      expect(bleConnector.cancel).toHaveBeenCalledWith('ble-c');
      await expect(third).resolves.toMatchObject({ success: false });
    });
  });

  describe('dispose', () => {
    it('should clean up', async () => {
      await expect(adapter.dispose()).resolves.toBeUndefined();
      expect(connector.reset).toHaveBeenCalled();
    });

    it('waits for a cancelled raw connector call before disconnecting and resetting', async () => {
      const operationId = await connectOperation();
      let resolveRawCall: (value: { address: string; publicKey: string }) => void = () => undefined;
      connector.callImpl.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveRawCall = resolve;
          })
      );
      jest.clearAllMocks();

      const pending = adapter.evmGetAddress(operationId, '', {
        path: "m/44'/60'/0'/0/0",
        operationId,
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

      resolveRawCall({ address: '0xABCD', publicKey: '0xpk' });
      await disposing;
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      expect(connector.reset).toHaveBeenCalledTimes(1);
    });
  });

  describe('activeTransport', () => {
    it('should return hid', () => {
      expect(adapter.activeTransport).toBe('hid');
    });

    it('should return ble when connector.connectionType is ble', () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      const bleAdapter = new LedgerAdapter(bleConnector);
      expect(bleAdapter.activeTransport).toBe('ble');
    });
  });

  describe('getAvailableTransports', () => {
    it('should return hid', () => {
      expect(adapter.getAvailableTransports()).toEqual(['hid']);
    });

    it('should return ble for a ble connector', () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      const bleAdapter = new LedgerAdapter(bleConnector);
      expect(bleAdapter.getAvailableTransports()).toEqual(['ble']);
    });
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
        ...createMockConnector(),
        connectionType,
        searchDevices: jest.fn().mockResolvedValue([device]),
        connect: jest.fn().mockResolvedValue({
          sessionId: connectionType,
          deviceInfo: { ...device, vendor: 'ledger', model: 'nanoX', firmwareVersion: '' },
        }),
      };
    };
    const usb = child('usb');
    const ble = child('ble');
    const sdk = new LedgerAdapter(createCombinedConnector([usb, ble]));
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
        const busy = { success: false, payload: { code: HardwareErrorCode.DeviceBusy } };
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

  it('blocks same-id reconnect until the late close event and closes only once', async () => {
    await connectOperation();
    let finish!: () => void;
    const closing = new Promise<void>(resolve => {
      finish = resolve;
    });
    (connector.disconnect as jest.Mock).mockImplementationOnce(async () => {
      await closing;
      connector._emit('device-disconnect', { connectId: 'dev-1' });
    });
    const first = adapter.disconnectTransport('usb');
    const duplicate = adapter.disconnectTransport('usb');
    await new Promise(resolve => setImmediate(resolve));
    try {
      expect(connector.disconnect).toHaveBeenCalledTimes(1);
      await expect(adapter.connectDevice('dev-1')).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceBusy },
      });
    } finally {
      finish();
      await Promise.all([first, duplicate]);
    }
    const operation = await connectOperation();
    await expect(adapter.getLedgerFirmwareVersion(operation)).resolves.toMatchObject({
      success: true,
    });
    expect(connector.connect).toHaveBeenCalledTimes(2);
    expect(connector.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ble', 'before dispatch', true],
    ['ble', 'after dispatch', true],
    ['ble', 'explicit release', true],
    ['ble', 'after dispatch', false],
    ['usb', 'after dispatch', true],
    ['usb', 'explicit release', true],
    ['usb', 'after dispatch', false],
  ] as const)(
    'preserves the outcome of a %s call ended %s (pinned=%s)',
    async (transport, phase, pinned) => {
      const connector = createMockConnector();
      const adapter = new LedgerAdapter({ ...connector, connectionType: transport });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        })
      );
      connector.connect.mockResolvedValue(ledgerSession('session', { connectionType: transport }));
      const acquired = await adapter.connectDevice('dev-1');
      if (!acquired.success) throw new Error('Expected a BLE operation');
      const operationId = acquired.payload;
      const beforeDispatch = phase === 'before dispatch';
      const explicit = phase === 'explicit release';
      const blockedMethod = beforeDispatch ? 'evmGetAddress' : 'evmSignMessage';
      let reply!: (value: { address: string; signature: string }) => void;
      const lateReply = new Promise<{ address: string; signature: string }>(resolve => {
        reply = resolve;
      });
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      connector.callImpl.mockImplementation(async (_sessionId, method) => {
        if (method !== blockedMethod) return { address: EVM_ADDR };
        markStarted();
        return lateReply;
      });

      const response = adapter.evmSignMessage(
        pinned ? operationId : 'dev-1',
        deriveDeviceFingerprint(EVM_ADDR),
        {
          path: "m/44'/60'/0'/0/0",
          message: 'Hello',
          ...(pinned ? { operationId } : {}),
        }
      );
      await started;
      const ending = explicit
        ? adapter.releaseOperation(operationId)
        : adapter.disconnectTransport(transport);
      try {
        const result = await settleWithin(response);
        const ambiguous = !beforeDispatch && !explicit;
        expect(result).toMatchObject({
          settled: true,
          value: {
            success: false,
            payload: {
              code: pinned
                ? HardwareErrorCode.OperationEnded
                : HardwareErrorCode.DeviceDisconnected,
              recovery: { scope: ambiguous ? 'unknown' : 'operation' },
              params: {
                ...(pinned ? { operationId } : {}),
                reason: explicit ? 'explicit' : 'disconnect',
                ...(ambiguous && { operationMayHaveCompleted: true, method: 'evmSignMessage' }),
              },
            },
          },
        });
        if (!ambiguous) {
          expect(result).not.toMatchObject({
            value: { payload: { params: { operationMayHaveCompleted: true } } },
          });
        }
      } finally {
        reply({ address: EVM_ADDR, signature: 'signed' });
        await ending;
      }
      expect(
        connector.callImpl.mock.calls.filter(([, method]) => method === 'evmSignMessage')
      ).toHaveLength(beforeDispatch ? 0 : 1);
    }
  );

  it('does not iterate unrelated sessions on an explicit target miss', async () => {
    const allowed = jest.fn(() => true);
    const sdk = new LedgerAdapter(connector, { isTransportAllowed: allowed });
    sdk.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
      sdk.uiResponse({ type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION, payload: { granted: true } })
    );
    const miss = async () => {
      allowed.mockClear();
      expect((await sdk.getLedgerFirmwareVersion('other-id')).success).toBe(false);
      return [...allowed.mock.calls];
    };
    const withoutSession = await miss();
    expect((await sdk.connectDevice('dev-1')).success).toBe(true);
    // An unrelated cached session must not add a transport policy lookup.
    expect(await miss()).toEqual(withoutSession);
    expect(connector.call).not.toHaveBeenCalled();
    await sdk.dispose();
  });

  describe('USB-first connector permission policy', () => {
    let usbAllowed = false;
    const permissions: string[] = [];
    beforeEach(() => {
      usbAllowed = false;
      permissions.length = 0;
      connector = createMockConnector();
      Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      jest
        .mocked(connector.searchDevices)
        .mockResolvedValue([
          { connectId: 'dev-1', deviceId: '', connectionType: 'ble', name: 'Ledger' },
        ]);
      jest
        .mocked(connector.connect)
        .mockResolvedValue(ledgerSession('ble-session', { connectionType: 'ble' }));
      connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
      adapter = new LedgerAdapter(connector, {
        isTransportAllowed: transport => transport === 'ble' || usbAllowed,
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, ({ payload }) => {
        permissions.push(payload.transportType);
        const granted = payload.transportType === 'ble' || usbAllowed;
        usbAllowed = false;
        adapter.uiResponse({ type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION, payload: { granted } });
      });
    });

    it.each(['call', 'acquire', 'picker'])(
      'uses only BLE from cold %s through connection',
      async entry => {
        const context = { knownConnections: [{ transport: 'ble', connectId: 'dev-1' }] as const };
        adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
          if (jest.mocked(connector.searchDevices).mock.calls.length > 1) {
            adapter.uiResponse({
              type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
              payload: { requestId: event.payload.requestId, sdkConnectId: 'dev-1' },
            });
          }
        });
        const result =
          entry === 'call'
            ? await adapter.evmGetAddress('', deriveDeviceFingerprint(EVM_ADDR), {
                ...context,
                path: "m/44'/60'/0'/0/0",
              })
            : await adapter.acquireOperation('', entry === 'picker' ? {} : context);
        expect(permissions).not.toContain('hid');
        expect(permissions).toContain('ble');
        expect(result.success).toBe(true);
        expect(connector.connect).toHaveBeenCalledWith('dev-1', { transportType: 'ble' });
        expect(
          jest.mocked(connector.searchDevices).mock.calls.map(([options]) => options?.transportType)
        ).toEqual(entry === 'picker' ? ['ble', 'ble'] : []);
      }
    );

    it.each([false, true])(
      'checks USB before and after explicit permission (enabled=%s)',
      async enabled => {
        usbAllowed = enabled;
        await expect(adapter.searchDevices({ transportType: 'usb' })).resolves.toEqual([]);
        await expect(adapter.connectDevice('usb-id')).resolves.toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.TransportNotAvailable },
        });
        expect(permissions).toEqual(enabled ? ['hid'] : []);
        expect(connector.searchDevices).not.toHaveBeenCalled();
        expect(connector.connect).not.toHaveBeenCalled();
      }
    );
  });

  it.each([false, true])(
    'does not scan or list USB when only BLE is allowed (combined=%s)',
    async combined => {
      const connector = createMockConnector();
      if (combined)
        Object.defineProperty(connector, 'availableTransports', { value: ['usb', 'ble'] });
      connector.searchDevices.mockResolvedValue([
        { connectId: 'usb-link', deviceId: 'usb-device', name: 'USB' },
        ...(combined
          ? [{ connectId: 'ble-link', deviceId: 'ble-device', name: 'BLE', connectionType: 'ble' }]
          : []),
      ]);
      const adapter = new LedgerAdapter(connector, {
        isTransportAllowed: transport => transport === 'ble',
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        })
      );
      try {
        await expect(adapter.searchDevices()).resolves.toMatchObject(
          combined ? [{ connectId: 'ble-link' }] : []
        );
        expect(connector.searchDevices.mock.calls).toEqual(
          combined ? [[{ transportType: 'ble', waitForAll: undefined }]] : []
        );
      } finally {
        await adapter.dispose();
      }
    }
  );

  it.each([
    [false, 'transport'],
    [true, 'transport'],
    [false, 'event'],
    [true, 'event'],
    [true, 'device only'],
  ] as const)(
    'cancels an untargeted install prompt on BLE shutdown (combined=%s, first=%s)',
    async (combined, first) => {
      const connector = createMockConnector();
      const adapter = new LedgerAdapter({
        ...connector,
        connectionType: 'ble',
        ...(combined && { availableTransports: ['usb', 'ble'] as const }),
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        })
      );
      jest
        .mocked(connector.connect)
        .mockResolvedValue(ledgerSession('ble-session', { connectionType: 'ble' }));
      const prompt = jest.fn();
      const close = jest.fn();
      adapter.on(UI_REQUEST.CLOSE_UI_WINDOW, close);
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, prompt);
      connector.callImpl.mockImplementation(async (_sessionId, method) => {
        if (method === 'evmSignMessage') {
          throw createHwkError({
            code: HardwareErrorCode.AppNotInstalled,
            message: 'Missing app',
            appName: 'Ethereum',
          });
        }
        return { address: EVM_ADDR };
      });
      try {
        expect((await adapter.connectDevice('dev-1')).success).toBe(true);
        const call = adapter.evmSignMessage('', deriveDeviceFingerprint(EVM_ADDR), {
          path: "m/44'/60'/0'/0/0",
          message: 'Hello',
          autoInstallApp: true,
        });
        await waitForCondition(() => prompt.mock.calls.length === 1);
        expect(prompt).toHaveBeenCalledTimes(1);
        connector._emit('device-disconnect', { connectId: 'other' });
        expect(close).not.toHaveBeenCalled();
        if (first === 'transport') await adapter.disconnectTransport('ble');
        connector._emit('device-disconnect', { connectId: 'dev-1' });
        if (first === 'event') await adapter.disconnectTransport('ble');
        adapter.uiResponse({ type: UI_RESPONSE.RECEIVE_INSTALL_APP, payload: { confirmed: true } });
        const outcome = await settleWithin(call);
        expect(connector.callImpl.mock.calls.map(([, method]) => method)).not.toContain(
          'installApp'
        );
        expect(outcome).toMatchObject({
          settled: true,
          value: { success: false, payload: { code: HardwareErrorCode.UserAborted } },
        });
        expect(close).toHaveBeenCalledTimes(1);
        if (first === 'device only') {
          jest
            .mocked(connector.connect)
            .mockResolvedValueOnce(ledgerSession('replacement', { connectionType: 'ble' }));
          const next = await adapter.connectDevice('dev-1');
          if (!next.success) throw new Error('Expected a new BLE operation');
          await expect(
            adapter.evmGetAddress(next.payload, '', {
              operationId: next.payload,
              path: "m/44'/60'/0'/0/0",
            })
          ).resolves.toMatchObject({ success: true });
          expect(connector.callImpl).toHaveBeenLastCalledWith(
            'replacement',
            'evmGetAddress',
            expect.anything()
          );
        }
      } finally {
        await adapter.dispose();
      }
    }
  );

  it.each([true, false])('guards dispatched installs (pin=%s)', async pinned => {
    const connector = createMockConnector();
    const adapter = new LedgerAdapter({ ...connector, connectionType: 'ble' });
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () =>
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload: { granted: true },
      })
    );
    adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, () =>
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_INSTALL_APP,
        payload: { confirmed: true },
      })
    );
    jest
      .mocked(connector.connect)
      .mockResolvedValue(ledgerSession('ble-session', { connectionType: 'ble' }));
    let markSent!: () => void;
    const sent = new Promise<void>(resolve => {
      markSent = resolve;
    });
    let completeInstall!: (value: unknown) => void;
    const install = new Promise(resolve => {
      completeInstall = resolve;
    });
    connector.callImpl.mockImplementation(async (_sessionId, method) => {
      if (method === 'installApp') {
        markSent();
        return install;
      }
      if (method === 'evmSignMessage') {
        throw createHwkError({
          code: HardwareErrorCode.AppNotInstalled,
          message: 'Ethereum app is missing',
          appName: 'Ethereum',
        });
      }
      return { address: EVM_ADDR };
    });
    try {
      const connected = await adapter.connectDevice('dev-1');
      if (!connected.success) throw new Error('Expected a BLE operation');
      const operationId = pinned ? connected.payload : undefined;
      const call = adapter.evmSignMessage(operationId ?? '', deriveDeviceFingerprint(EVM_ADDR), {
        path: "m/44'/60'/0'/0/0",
        message: 'Hello',
        operationId,
        autoInstallApp: true,
      });
      await Promise.race([
        sent,
        call.then(() => {
          throw new Error('Auto-install never dispatched');
        }),
      ]);
      if (!pinned) connector._emit('device-disconnect', { connectId: 'dev-1' });
      await adapter.disconnectTransport('ble');
      await expect(call).resolves.toMatchObject({
        success: false,
        payload: {
          code: pinned ? HardwareErrorCode.OperationEnded : HardwareErrorCode.DeviceDisconnected,
          params: {
            ...(pinned && { operationId }),
            reason: 'disconnect',
            operationMayHaveCompleted: true,
            method: 'installApp',
          },
          recovery: { scope: 'unknown' },
        },
      });
      expect(
        connector.callImpl.mock.calls.filter(([, method]) => method === 'evmSignMessage')
      ).toHaveLength(1);
      expect(
        connector.callImpl.mock.calls.filter(([, method]) => method === 'installApp')
      ).toHaveLength(1);
    } finally {
      completeInstall({});
      await adapter.dispose();
    }
  });

  it('verifies and signs over USB after a previous BLE operation when BLE is disabled', async () => {
    const connector = createMockConnector();
    const combo: IConnector = { ...connector, availableTransports: ['usb', 'ble'] };
    let bleAllowed = true;
    const adapter = new LedgerAdapter(combo, {
      isTransportAllowed: transport => transport === 'usb' || bleAllowed,
    });
    const requestedTransports: string[] = [];
    adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, ({ payload }) => {
      requestedTransports.push(payload.transportType);
      adapter.uiResponse({
        type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
        payload:
          !bleAllowed && payload.transportType === 'ble'
            ? { granted: false, reason: 'bluetoothDisabledInApp' }
            : { granted: true },
      });
    });
    connector.searchDevices.mockImplementation(async (options?: ConnectorSearchDevicesOptions) => {
      const type = options?.transportType ?? 'ble';
      return [{ connectId: `${type}-device`, deviceId: '', name: 'Nano X', connectionType: type }];
    });
    connector.connect.mockImplementation(async (connectId: string) =>
      ledgerSession(`${connectId}-session`, {
        connectId,
        connectionType: connectId === 'ble-device' ? 'ble' : 'usb',
      })
    );
    connector.callImpl.mockImplementation(async (_sessionId, method) =>
      method === 'evmSignMessage' ? { signature: 'signed' } : { address: EVM_ADDR }
    );

    await adapter.searchDevices({ transportType: 'ble' });
    const operation = await adapter.connectDevice('ble-device');
    expect(operation.success).toBe(true);
    const fingerprint = deriveDeviceFingerprint(EVM_ADDR);
    const signParams = { path: "m/44'/60'/0'/0/0", message: 'Hello' };
    await expect(
      adapter.evmSignMessage('ble-device', fingerprint, signParams)
    ).resolves.toMatchObject({
      success: true,
    });

    bleAllowed = false;
    requestedTransports.length = 0;
    connector.searchDevices.mockClear();
    await adapter.disconnectTransport('ble');
    expect(combo.disconnect).toHaveBeenCalledWith('ble-device-session');

    await expect(
      adapter.evmSignMessage('ble-device', fingerprint, {
        ...signParams,
        knownConnections: [{ transport: 'ble', connectId: 'ble-device' }],
      })
    ).resolves.toMatchObject({ success: true, payload: { signature: 'signed' } });
    expect(connector.callImpl).toHaveBeenLastCalledWith(
      'usb-device-session',
      'evmSignMessage',
      expect.anything()
    );
    expect(requestedTransports).not.toContain('ble');
    expect(connector.searchDevices).not.toHaveBeenCalledWith(
      expect.objectContaining({ transportType: 'ble' })
    );

    await expect(adapter.searchDeviceTargets({ transportType: 'ble' })).rejects.toMatchObject({
      params: { permissionDeniedReason: 'bluetoothDisabledInApp' },
    });
    await expect(adapter.bindBleDevice({})).resolves.toMatchObject({
      success: false,
      payload: { params: { permissionDeniedReason: 'bluetoothDisabledInApp' } },
    });
    await adapter.dispose();
  });

  describe('_ensureDevicePermission transport propagation', () => {
    it('emits REQUEST_DEVICE_PERMISSION with transportType=ble for a BLE connector', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      const bleAdapter = new LedgerAdapter(bleConnector);
      const listener = jest.fn();
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, listener);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      await bleAdapter.searchDevices();

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ transportType: 'ble' }),
        })
      );
    });

    it('emits REQUEST_DEVICE_PERMISSION with transportType=hid for a USB connector', async () => {
      const listener = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, listener);
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      await adapter.searchDevices();

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ transportType: 'hid' }),
        })
      );
    });

    it('throws DevicePermissionDenied when the consumer replies granted=false', async () => {
      // Drop the default granted=true listener installed in beforeEach so
      // this test gets a clean event slot.
      (
        adapter as unknown as { emitter: { removeAllListeners(e: string): void } }
      ).emitter.removeAllListeners(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: false },
        });
      });

      await expect(adapter.searchDevices()).rejects.toMatchObject({
        code: HardwareErrorCode.DevicePermissionDenied,
      });
    });

    it('preserves permission denial detail when the consumer replies granted=false with reason', async () => {
      (
        adapter as unknown as { emitter: { removeAllListeners(e: string): void } }
      ).emitter.removeAllListeners(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: {
            granted: false,
            reason: 'bluetoothTurnedOff',
          },
        });
      });

      await expect(adapter.searchDevices()).rejects.toMatchObject({
        code: HardwareErrorCode.DevicePermissionDenied,
        params: { permissionDeniedReason: 'bluetoothTurnedOff' },
      });
    });

    it('preserves permission denial detail in chain call failure payload', async () => {
      (
        adapter as unknown as { emitter: { removeAllListeners(e: string): void } }
      ).emitter.removeAllListeners(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
      adapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: {
            granted: false,
            reason: 'bluetoothTurnedOff',
          },
        });
      });

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DevicePermissionDenied);
        expect(result.payload.params).toEqual({
          permissionDeniedReason: 'bluetoothTurnedOff',
        });
      }
      expect(connector.call).not.toHaveBeenCalled();
    });
  });

  describe('switchTransport', () => {
    it('should be a no-op (transport is fixed at connector creation)', async () => {
      await expect(adapter.switchTransport('ble')).resolves.toBeUndefined();
    });
  });

  describe('event listeners', () => {
    it('should register and invoke listeners with on()', () => {
      const listener = jest.fn();
      adapter.on('device-connect', listener);
      (adapter as any).emitter.emit('device-connect', {
        type: 'device-connect',
        payload: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-1',
          connectId: 'dev-1',
          connectionType: 'usb',
        },
      });
      expect(listener).toHaveBeenCalled();
    });

    it('should remove listeners with off()', () => {
      const listener = jest.fn();
      adapter.on('device-connect', listener);
      adapter.off('device-connect', listener);
      (adapter as any).emitter.emit('device-connect', {
        type: 'device-connect',
        payload: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-1',
          connectId: 'dev-1',
          connectionType: 'usb',
        },
      });
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('auto-connect', () => {
    it('should auto search+connect when calling evmGetAddress without prior connectDevice', async () => {
      connector.callImpl.mockResolvedValueOnce({
        address: '0xABCD',
        publicKey: '0xpk',
      });

      // Do NOT call adapter.connectDevice() first
      const result = await adapter.evmGetAddress('', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload.address).toBe('0xABCD');
      }
      // Should have auto-searched
      expect(connector.searchDevices).toHaveBeenCalled();
      // Should have auto-connected to the single device
      expect(connector.connect).toHaveBeenCalledWith('dev-1');
      // Should have called with the resolved session
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'evmGetAddress',
        expect.any(Object)
      );
    });

    it('should not reuse a stale USB session after searchDevices requests a session reset', async () => {
      connector.callImpl.mockResolvedValueOnce({
        address: '0xOLD',
        publicKey: '0xold',
      });

      const first = await adapter.evmGetAddress('', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });
      expect(first.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledWith('dev-1');

      connector.searchDevices.mockResolvedValue([
        { connectId: 'dev-2', deviceId: 'dev-2', name: 'Nano Y', model: 'nanoY' },
      ]);
      connector.connect.mockResolvedValue({
        sessionId: 'session-dev-2',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoY',
          firmwareVersion: 'unknown',
          deviceId: 'dev-2',
          connectId: 'dev-2',
          connectionType: 'usb',
        },
      } as ConnectorSession);
      connector.callImpl.mockResolvedValueOnce({
        address: '0xNEW',
        publicKey: '0xnew',
      });

      await adapter.searchDevices({ resetSession: true });
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      const second = await adapter.evmGetAddress('', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(second.success).toBe(true);
      expect(connector.connect).toHaveBeenLastCalledWith('dev-2');
      expect(connector.call).toHaveBeenLastCalledWith(
        'session-dev-2',
        'evmGetAddress',
        expect.any(Object)
      );
    });

    it('resetState releases the old session before allowing a fresh call', async () => {
      const connected = await adapter.connectDevice('dev-1');
      expect(connected.success).toBe(true);

      let resolveDisconnect: () => void = () => undefined;
      connector.disconnect.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveDisconnect = resolve;
          })
      );
      adapter.resetState();

      await expect(
        adapter.evmGetAddress('', '', {
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
        })
      ).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceBusy },
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      expect(connector.connect).toHaveBeenCalledTimes(1);

      resolveDisconnect();
      await new Promise(resolve => setImmediate(resolve));
      connector.callImpl.mockResolvedValueOnce({ address: '0xNEW', publicKey: '0xnew' });
      await expect(
        adapter.evmGetAddress('', '', {
          path: "m/44'/60'/0'/0/0",
          showOnDevice: false,
        })
      ).resolves.toMatchObject({ success: true });
      expect(connector.connect).toHaveBeenCalledTimes(2);
    });

    it('does not replay an acquired USB operation even with a verified fingerprint', async () => {
      const expectedFingerprint = deriveDeviceFingerprint(EVM_ADDR);

      // First: establish a session
      await adapter.connectDevice('dev-1');

      // Simulate disconnect error on first call, success on retry
      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockRejectedValueOnce(
          Object.assign(new Error('session not found'), { _tag: 'DeviceSessionNotFound' })
        )
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ address: '0xRETRY' });

      // After disconnect, searchDevices returns a new device ID (DMK regenerates UUIDs)
      connector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-new', deviceId: 'dev-new', name: 'Nano X', model: 'nanoX' },
      ]);
      connector.connect.mockResolvedValueOnce({
        sessionId: 'session-new',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-new',
          connectId: 'dev-new',
          connectionType: 'usb',
        },
      });

      const result = await adapter.evmGetAddress('dev-1', expectedFingerprint, {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceDisconnected },
      });
      expect(connector.connect).not.toHaveBeenCalledWith('dev-new');
      expect(connector.callImpl).toHaveBeenCalledTimes(2);
    });

    it('should fail closed when a USB target misses and no device fingerprint is available', async () => {
      await adapter.connectDevice('dev-1');

      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('session not found'), { _tag: 'DeviceSessionNotFound' })
      );
      connector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-new', deviceId: 'dev-new', name: 'Nano X', model: 'nanoX' },
      ]);

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceDisconnected);
      }
      expect(connector.connect).not.toHaveBeenCalledWith('dev-new');
    });

    it('should not replay a signing request after an APDU timeout', async () => {
      const expectedFingerprint = deriveDeviceFingerprint(EVM_ADDR);

      await adapter.connectDevice('dev-1');

      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockRejectedValueOnce(
          Object.assign(new Error('apdu timeout'), { _tag: 'SendApduTimeoutError' })
        )
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ signature: '0xSIGNED' });

      connector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-1', deviceId: 'dev-1', name: 'Nano X', model: 'nanoX' },
      ]);
      connector.connect.mockResolvedValueOnce({
        sessionId: 'session-target',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-1',
          connectId: 'dev-1',
          connectionType: 'usb',
        },
      });
      jest.clearAllMocks();

      const result = await adapter.evmSignMessage('dev-1', expectedFingerprint, {
        path: "m/44'/60'/0'/0/0",
        message: 'Hello',
      });

      expect(result).toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.OperationTimeout,
          recovery: { scope: 'unknown' },
          params: {
            operationMayHaveCompleted: true,
            method: 'evmSignMessage',
          },
        },
      });
      expect(connector.connect).not.toHaveBeenCalledWith('dev-1');
      expect(connector.call).not.toHaveBeenCalledWith(
        'session-target',
        'evmSignMessage',
        expect.anything()
      );
    });

    it('releases a timed-out session and permits a separate new operation', async () => {
      await adapter.connectDevice('dev-1');

      connector.connect.mockResolvedValueOnce({
        sessionId: 'session-retry',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-1',
          connectId: 'dev-1',
          connectionType: 'usb',
        },
      } as ConnectorSession);

      connector.callImpl
        .mockRejectedValueOnce(
          Object.assign(new Error('apdu timeout'), { _tag: 'SendApduTimeoutError' })
        )
        .mockResolvedValueOnce({ address: '0xRECOVERED', publicKey: '0xpk' });

      const failed = await adapter.btcGetPublicKey('dev-1', '', {
        path: "m/44'/0'/0'",
        showOnDevice: false,
      });
      expect(failed.success).toBe(false);
      expect(connector.disconnect).toHaveBeenCalledWith('session-abc');
      expect(connector.callImpl).toHaveBeenCalledTimes(1);

      const recovered = await adapter.evmGetAddress('', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(recovered.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledTimes(2);
      expect(connector.call).toHaveBeenLastCalledWith(
        'session-retry',
        'evmGetAddress',
        expect.objectContaining({ path: "m/44'/60'/0'/0/0" })
      );
    });

    it('asks the host to select when multiple USB devices are present', async () => {
      connector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-A', deviceId: 'dev-A', name: 'Nano X', model: 'nanoX' },
        { connectId: 'dev-B', deviceId: 'dev-B', name: 'Nano S', model: 'nanoS' },
      ]);
      connector.connect.mockResolvedValueOnce({
        sessionId: 'session-B',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoS',
          firmwareVersion: 'unknown',
          deviceId: 'dev-B',
          connectId: 'dev-B',
          connectionType: 'usb',
        },
      });
      connector.callImpl.mockResolvedValueOnce({ address: '0xFALLBACK', publicKey: '0xpk' });
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        expect(event.payload.devices.map(device => device.connectId)).toEqual(['dev-A', 'dev-B']);
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { sdkConnectId: 'dev-B', requestId: event.payload.requestId },
        });
      });

      const result = await adapter.evmGetAddress('', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledWith('dev-B');
      expect(connector.connect).not.toHaveBeenCalledWith('dev-A');
    });

    it('selects an unbound BLE device, then checks its wallet before the call', async () => {
      const save = acknowledgeBindings();
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ address: 'business-address' });
      const select = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        select();
        expect(connector.connect).not.toHaveBeenCalled();
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: {
            sdkConnectId: event.payload.devices[0].connectId,
            requestId: event.payload.requestId,
          },
        });
      });

      const result = await adapter.evmGetAddress('', deriveDeviceFingerprint(EVM_ADDR), {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result).toMatchObject({ success: true, payload: { address: 'business-address' } });
      expect(select).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(1);
      expect(connector.callImpl).toHaveBeenCalledTimes(2);
    });

    it('does not save or reuse a picked BLE device holding a different wallet', async () => {
      const save = acknowledgeBindings();
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      connector.callImpl.mockResolvedValueOnce({ address: 'different-wallet' });
      const select = pickDevice();
      const fingerprint = deriveDeviceFingerprint(EVM_ADDR);
      const params = { path: "m/44'/60'/0'/0/1", showOnDevice: false };

      const result = await adapter.evmGetAddress('', fingerprint, params);

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceMismatch },
      });
      expect(connector.callImpl).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(connector.disconnect).toHaveBeenCalledTimes(1);

      // The next call asks again instead of reusing the wrong device.
      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ address: 'business-address' });
      expect((await adapter.evmGetAddress('', fingerprint, params)).success).toBe(true);
      expect(select).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('cancels a correlated BLE selection without opening the device', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      adapter.on(UI_REQUEST.REQUEST_SELECT_DEVICE, event => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_SELECT_DEVICE,
          payload: { requestId: event.payload.requestId, cancelled: true },
        });
      });
      const result = await adapter.evmGetAddress('', deriveDeviceFingerprint('expected-wallet'), {
        path: "m/44'/60'/0'/0/0",
      });
      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.UserAborted },
      });
      expect(connector.connect).not.toHaveBeenCalled();
      expect(connector.callImpl).not.toHaveBeenCalled();
    });

    it('fails without waiting when BLE binding has no host listener', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      const result = await adapter.evmGetAddress('', deriveDeviceFingerprint('expected-wallet'), {
        path: "m/44'/60'/0'/0/0",
      });
      expect(result.success).toBe(false);
      expect(connector.connect).not.toHaveBeenCalled();
    });

    it('uses a known BLE hint without rediscovery and keeps host context out of APDUs', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      connector.callImpl.mockResolvedValue({ address: 'verified-address' });
      const result = await adapter.evmGetAddress('stale-usb', '', {
        path: "m/44'/60'/0'/0/0",
        knownConnections: [{ transport: 'ble', connectId: 'dev-1' }],
        extra: { dbDeviceId: 'ledger-db' },
        allowDeviceSelection: false,
      });
      expect(result.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledWith('dev-1');
      expect(connector.searchDevices).not.toHaveBeenCalled();
      expect(connector.callImpl).toHaveBeenLastCalledWith(expect.any(String), 'evmGetAddress', {
        path: "m/44'/60'/0'/0/0",
      });
    });

    it('binds a new BLE address and pins unlock retries to the selected target', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      const fingerprint = deriveDeviceFingerprint(EVM_ADDR);
      connector.callImpl.mockResolvedValue({ address: EVM_ADDR });
      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockRejectedValueOnce(
          Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked })
        );
      const unlock = jest.fn(() => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
          payload: { confirmed: true },
        });
      });
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, unlock);
      const select = pickDevice();
      const verified = acknowledgeBindings();
      const params = { path: "m/44'/60'/0'/0/0", showOnDevice: false };

      expect((await adapter.evmGetAddress('', fingerprint, params)).success).toBe(true);
      expect((await adapter.evmGetAddress('dev-1', fingerprint, params)).success).toBe(true);

      expect(select).toHaveBeenCalledTimes(1);
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(verified).toHaveBeenCalledTimes(1);
      expect(verified).toHaveBeenCalledWith({
        requestId: expect.any(String),
        selectionRequestId: expect.any(String),
        connection: { transport: 'ble', connectId: 'dev-1' },
        identity: { vendor: 'ledger', type: 'chainFingerprint', chain: 'evm', value: fingerprint },
        extra: undefined,
        operationId: undefined,
      });
    });

    it('drops an unchecked BLE pick on a wrong app and saves the next checked pick', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      const save = acknowledgeBindings();
      const select = pickDevice();
      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('Wrong app opened'), { _tag: ERROR_TAG.WrongAppOpened })
      );
      const fingerprint = deriveDeviceFingerprint(EVM_ADDR);
      const params = { path: "m/44'/60'/0'/0/1", extra: { dbDeviceId: 'ledger-db' } };

      const result = await adapter.evmGetAddress('', fingerprint, params);

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.WrongApp },
      });
      // The wallet check never finished, so the pick is neither saved nor kept.
      expect(save).not.toHaveBeenCalled();
      expect(connector.disconnect).toHaveBeenCalledTimes(1);

      connector.callImpl
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ address: 'business-address' });
      expect((await adapter.evmGetAddress('', fingerprint, params)).success).toBe(true);
      expect(select).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('saves a BLE pick checked after an unlock retry', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      const save = acknowledgeBindings();
      const select = pickDevice();
      adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
          payload: { confirmed: true },
        });
      });
      connector.callImpl
        .mockRejectedValueOnce(
          Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked })
        )
        .mockResolvedValueOnce({ address: EVM_ADDR })
        .mockResolvedValueOnce({ address: 'business-address' });

      const result = await adapter.evmGetAddress('', deriveDeviceFingerprint(EVM_ADDR), {
        path: "m/44'/60'/0'/0/1",
      });

      expect(result).toMatchObject({ success: true, payload: { address: 'business-address' } });
      expect(select).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(1);
    });

    describe('all-network bundle on an unchecked BLE pick', () => {
      const solAddress = 'SoLExpectedFingerprintAddress';
      const bundle = [
        {
          network: 'evm',
          methodName: 'evmGetAddress' as const,
          path: "m/44'/60'/0'/0/0",
          chainId: 1,
          deviceId: deriveDeviceFingerprint(EVM_ADDR),
        },
        {
          network: 'sol',
          methodName: 'solGetAddress' as const,
          path: "m/44'/501'/0'/0'",
          deviceId: deriveDeviceFingerprint(solAddress),
        },
      ];
      const appNotInstalled = () =>
        Object.assign(new Error('Failed to open "Ethereum"'), {
          _tag: 'OpenAppCommandError',
          errorCode: '6807',
          statusCode: '6807',
          appName: 'Ethereum',
        });

      it('keeps the shared pick when the first item fails before its wallet check', async () => {
        Object.defineProperty(connector, 'connectionType', { value: 'ble' });
        const save = acknowledgeBindings();
        const select = pickDevice();
        connector.callImpl
          .mockRejectedValueOnce(appNotInstalled())
          .mockResolvedValueOnce({ address: solAddress })
          .mockResolvedValueOnce({ address: 'business-address' });

        const result = await adapter.allNetworkGetAddress('', '', {
          autoInstallApp: false,
          bundle,
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.payload[0]).toMatchObject({
            success: false,
            payload: { code: HardwareErrorCode.AppNotInstalled },
          });
          expect(result.payload[1]).toMatchObject({
            success: true,
            payload: { address: 'business-address' },
          });
        }
        expect(select).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledTimes(1);
        expect(connector.disconnect).not.toHaveBeenCalled();
      });

      it('drops the shared pick when no item passes its wallet check', async () => {
        Object.defineProperty(connector, 'connectionType', { value: 'ble' });
        const save = acknowledgeBindings();
        const select = pickDevice();
        connector.callImpl.mockRejectedValueOnce(appNotInstalled());

        const result = await adapter.allNetworkGetAddress('', '', {
          autoInstallApp: false,
          bundle: [bundle[0]],
        });

        expect(result.success).toBe(true);
        expect(save).not.toHaveBeenCalled();
        expect(connector.disconnect).toHaveBeenCalledTimes(1);

        connector.callImpl
          .mockResolvedValueOnce({ address: EVM_ADDR })
          .mockResolvedValueOnce({ address: 'business-address' });
        expect((await adapter.evmGetAddress('', bundle[0].deviceId, bundle[0])).success).toBe(true);
        expect(select).toHaveBeenCalledTimes(2);
        expect(save).toHaveBeenCalledTimes(1);
      });
    });

    it('connects the explicitly targeted device even when multiple USB devices are present', async () => {
      connector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-A', deviceId: 'dev-A', name: 'Nano X', model: 'nanoX' },
        { connectId: 'dev-B', deviceId: 'dev-B', name: 'Nano S', model: 'nanoS' },
      ]);
      connector.connect.mockResolvedValueOnce({
        sessionId: 'session-B',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoS',
          firmwareVersion: 'unknown',
          deviceId: 'dev-B',
          connectId: 'dev-B',
          connectionType: 'usb',
        },
      });
      connector.callImpl.mockResolvedValueOnce({ address: '0xTARGET', publicKey: '0xpk' });

      const result = await adapter.evmGetAddress('dev-B', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledWith('dev-B');
      expect(connector.connect).not.toHaveBeenCalledWith('dev-A');
    });

    it('should reject BLE business calls with an empty connectId instead of auto-selecting a device', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValueOnce([
        { connectId: 'A58F', deviceId: 'A58F', name: 'Leo', model: 'nanoX' },
        { connectId: '0738', deviceId: '0738', name: 'Andox', model: 'nanoX' },
      ]);
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await bleAdapter.btcGetPublicKey('', '', {
        path: "m/44'/0'/0'",
        showOnDevice: false,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceNotFound);
      }
      expect(bleConnector.searchDevices).not.toHaveBeenCalled();
      expect(bleConnector.connect).not.toHaveBeenCalled();
    });

    it('should directly connect BLE business calls when connectId is provided', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValueOnce([
        { connectId: 'dev-A', deviceId: 'dev-A', name: 'Nano X', model: 'nanoX' },
      ]);
      bleConnector.connect.mockResolvedValueOnce({
        sessionId: 'session-dev-A',
        deviceInfo: {
          vendor: 'ledger',
          model: 'nanoX',
          firmwareVersion: 'unknown',
          deviceId: 'dev-A',
          connectId: 'dev-A',
          connectionType: 'ble',
        },
      } as ConnectorSession);
      bleConnector.callImpl.mockResolvedValueOnce({ address: '0xBLE', publicKey: '0xpk' });
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await bleAdapter.evmGetAddress('dev-A', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result.success).toBe(true);
      expect(bleConnector.searchDevices).not.toHaveBeenCalled();
      expect(bleConnector.connect).toHaveBeenCalledWith('dev-A');
      expect(bleConnector.call).toHaveBeenCalledWith(
        'session-dev-A',
        'evmGetAddress',
        expect.objectContaining({ path: "m/44'/60'/0'/0/0" })
      );
    });

    it('returns a known BLE endpoint failure without scanning or selecting a replacement', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([
        { connectId: 'dev-A', deviceId: 'dev-A', name: 'Nano X', model: 'nanoX' },
      ]);
      bleConnector.connect
        .mockRejectedValueOnce(
          Object.assign(new Error('not advertising'), {
            _tag: 'DeviceNotAdvertisingError',
            code: HardwareErrorCode.DeviceNotFound,
          })
        )
        .mockResolvedValueOnce({
          sessionId: 'session-dev-A',
          deviceInfo: {
            vendor: 'ledger',
            model: 'nanoX',
            firmwareVersion: 'unknown',
            deviceId: 'dev-A',
            connectId: 'dev-A',
            connectionType: 'ble',
          },
        } as ConnectorSession);
      bleConnector.callImpl.mockResolvedValueOnce({ address: '0xBLE', publicKey: '0xpk' });
      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      const result = await bleAdapter.evmGetAddress('dev-A', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceNotFound },
      });
      expect(bleConnector.connect).toHaveBeenNthCalledWith(1, 'dev-A');
      expect(bleConnector.connect).toHaveBeenCalledTimes(1);
      expect(bleConnector.searchDevices).not.toHaveBeenCalled();
      expect(bleConnector.callImpl).not.toHaveBeenCalled();
    });

    it('does not reconnect or replay BLE connection-level errors after acquire', async () => {
      const bleConnector = createMockConnector();
      (bleConnector as unknown as { connectionType: string }).connectionType = 'ble';
      bleConnector.searchDevices.mockResolvedValue([
        { connectId: 'A58F', deviceId: 'dmk-path-a58f', name: 'Leo', model: 'nanoX' },
      ]);
      bleConnector.connect
        .mockResolvedValueOnce({
          sessionId: 'session-a58f-initial',
          deviceInfo: {
            vendor: 'ledger',
            model: 'nanoX',
            firmwareVersion: 'unknown',
            deviceId: 'dmk-path-a58f',
            connectId: 'A58F',
            connectionType: 'ble',
          },
        } as ConnectorSession)
        .mockResolvedValueOnce({
          sessionId: 'session-a58f-retry',
          deviceInfo: {
            vendor: 'ledger',
            model: 'nanoX',
            firmwareVersion: 'unknown',
            deviceId: 'dmk-path-a58f',
            connectId: 'A58F',
            connectionType: 'ble',
          },
        } as ConnectorSession);
      bleConnector.callImpl
        .mockRejectedValueOnce(
          Object.assign(new Error('session not found'), { _tag: 'DeviceSessionNotFound' })
        )
        .mockResolvedValueOnce({ address: '0xBLE', publicKey: '0xpk' });

      const bleAdapter = new LedgerAdapter(bleConnector);
      bleAdapter.on(UI_REQUEST.REQUEST_DEVICE_PERMISSION, () => {
        bleAdapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_DEVICE_PERMISSION,
          payload: { granted: true },
        });
      });

      await bleAdapter.connectDevice('A58F');
      const result = await bleAdapter.evmGetAddress('A58F', '', {
        path: "m/44'/60'/0'/0/0",
        showOnDevice: false,
      });

      expect(result).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.DeviceDisconnected },
      });
      expect(bleConnector.connect).toHaveBeenCalledTimes(1);
      expect(bleConnector.connect).not.toHaveBeenCalledWith(undefined);
      expect(bleConnector.call).toHaveBeenLastCalledWith(
        'session-a58f-initial',
        'evmGetAddress',
        expect.objectContaining({ path: "m/44'/60'/0'/0/0" })
      );
    });
  });

  describe('event forwarding from connector', () => {
    it('should forward device-connect events', () => {
      const listener = jest.fn();
      adapter.on('device-connect', listener);

      connector._emit('device-connect', {
        device: {
          connectId: 'dev-2',
          deviceId: 'dev-2',
          name: 'Nano S',
          model: 'nanoS',
        },
      });

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'device-connect',
          payload: expect.objectContaining({
            vendor: 'ledger',
            model: 'nanoS',
            connectId: 'dev-2',
          }),
        })
      );
    });

    it('should forward device-disconnect events', () => {
      const listener = jest.fn();
      adapter.on('device-disconnect', listener);

      connector._emit('device-disconnect', { connectId: 'dev-1' });

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'device-disconnect',
          payload: { connectId: 'dev-1' },
        })
      );
    });
  });

  describe('getDeviceInfo', () => {
    it('should return cached device info after searchDevices', async () => {
      await adapter.searchDevices();
      const result = await adapter.getDeviceInfo('dev-1', 'dev-1');
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload).toMatchObject({
          vendor: 'ledger',
          connectId: 'dev-1',
        });
      }
    });

    it('should return failure when device not in cache', async () => {
      const result = await adapter.getDeviceInfo('unknown', 'unknown');
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.DeviceNotFound);
      }
    });
  });

  describe('autoInstallApp (commonParams)', () => {
    const evmFingerprintAddress = '0xabcd000000000000000000000000000000000000';
    const evmFingerprint = deriveDeviceFingerprint(evmFingerprintAddress);
    const solFingerprintAddress = 'SoLExpectedFingerprintAddress';
    const solFingerprint = deriveDeviceFingerprint(solFingerprintAddress);
    const btcFingerprint = 'deadbeef';
    const evmItem = {
      network: 'evm',
      methodName: 'evmGetAddress' as const,
      path: "m/44'/60'/0'/0/0",
      chainId: 1,
      deviceId: evmFingerprint,
    };

    function makeAppNotInstalledErr(appName = 'Cardano'): Error {
      return Object.assign(new Error(`Failed to open "${appName}"`), {
        _tag: 'OpenAppCommandError',
        errorCode: '6807',
        statusCode: '6807',
        appName,
      });
    }

    const methodsCalled = () => connector.callImpl.mock.calls.map((c: unknown[]) => c[1]);

    it('prompts, installs, then retries the original call on confirm', async () => {
      connector.callImpl
        .mockRejectedValueOnce(makeAppNotInstalledErr('Cardano')) // open app fails
        .mockResolvedValueOnce(undefined) // installApp
        .mockResolvedValueOnce({ address: '0xABCD', publicKey: '0xpk' }); // retry

      await adapter.connectDevice('dev-1');

      let requestedAppName: string | undefined;
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, evt => {
        requestedAppName = (evt as { payload: { appName: string } }).payload.appName;
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: true },
        });
      });

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        autoInstallApp: true,
      });

      expect(requestedAppName).toBe('Cardano');
      expect(result.success).toBe(true);
      if (result.success) expect(result.payload.address).toBe('0xABCD');
      expect(methodsCalled()).toEqual(['evmGetAddress', 'installApp', 'evmGetAddress']);
    });

    it('does not dispatch installApp when progress=0 is cancelled synchronously', async () => {
      connector.callImpl.mockRejectedValueOnce(makeAppNotInstalledErr('Cardano'));
      await adapter.connectDevice('dev-1');
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: true },
        });
      });
      // The adapter emits progress 0 on confirm, so the dialog goes straight to
      // "installing". A listener that cancels right there is the guard this
      // exercises: without a check before dispatch, the install still reaches
      // the device while the caller is told it was aborted.
      adapter.on('ui-event', event => {
        if (event.type === EConnectorInteraction.AppInstallProgress) {
          adapter.cancel();
        }
      });

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        autoInstallApp: true,
      });

      expect(result.success).toBe(false);
      expect(methodsCalled()).not.toContain('installApp');
    });

    it('surfaces UserAborted without installing when the user declines', async () => {
      connector.callImpl.mockRejectedValueOnce(makeAppNotInstalledErr('Cardano'));
      await adapter.connectDevice('dev-1');
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, () => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: false },
        });
      });

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
        autoInstallApp: true,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
      }
      expect(methodsCalled()).not.toContain('installApp');
    });

    it('does not prompt when autoInstallApp is off (default failure path)', async () => {
      connector.callImpl.mockRejectedValueOnce(makeAppNotInstalledErr('Cardano'));
      await adapter.connectDevice('dev-1');
      const onInstall = jest.fn();
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, onInstall);

      const result = await adapter.evmGetAddress('dev-1', '', {
        path: "m/44'/60'/0'/0/0",
      });

      expect(onInstall).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(methodsCalled()).not.toContain('installApp');
    });

    describe('all-network wallet check', () => {
      const uncheckedSolItem = {
        network: 'sol',
        methodName: 'solGetAddress' as const,
        path: "m/44'/501'/0'/0'",
      };
      const lockedErr = () =>
        Object.assign(new Error('Ledger is locked'), { code: HardwareErrorCode.DeviceLocked });
      const confirmUnlock = () =>
        adapter.on(UI_REQUEST.REQUEST_DEVICE_CONNECT, () => {
          adapter.uiResponse({
            type: UI_RESPONSE.RECEIVE_DEVICE_CONNECT,
            payload: { confirmed: true },
          });
        });

      it('ends an operation whose wallet check fails, so later calls cannot run unchecked on it', async () => {
        connector.callImpl.mockResolvedValueOnce({ address: '0xANOTHERWALLET' });
        const operationId = await connectOperation();

        const mismatch = await adapter.evmGetAddress(operationId, evmFingerprint, {
          path: evmItem.path,
        });
        const next = await adapter.evmGetAddress(operationId, '', { path: evmItem.path });

        expect(mismatch).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(next).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.OperationEnded },
        });
        expect(methodsCalled()).toEqual(['evmGetAddress']);
      });

      it('does not derive an unchecked chain when no item has verified the wallet', async () => {
        connector.callImpl.mockRejectedValueOnce(makeAppNotInstalledErr('Ethereum'));
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          autoInstallApp: false,
          bundle: [evmItem, uncheckedSolItem],
        });

        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(methodsCalled()).toEqual(['evmGetAddress']);
      });

      it('derives an unchecked chain once an item has verified the wallet', async () => {
        connector.callImpl
          .mockResolvedValueOnce({ address: evmFingerprintAddress })
          .mockResolvedValueOnce({ address: '0xEVM' })
          .mockResolvedValueOnce({ address: 'SOL' })
          .mockResolvedValueOnce({ address: solFingerprintAddress });
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [evmItem, uncheckedSolItem],
        });

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.payload.map(item => item.success)).toEqual([true, true]);
      });

      it('verifies the wallet first when an unchecked chain is listed before a checked one', async () => {
        connector.callImpl
          .mockResolvedValueOnce({ address: evmFingerprintAddress })
          .mockResolvedValueOnce({ address: '0xEVM' })
          .mockResolvedValueOnce({ address: 'SOL' })
          .mockResolvedValueOnce({ address: solFingerprintAddress });
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [uncheckedSolItem, evmItem],
        });

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.payload.map(item => item.methodName)).toEqual([
          'solGetAddress',
          'evmGetAddress',
        ]);
        expect(result.payload.map(item => item.success)).toEqual([true, true]);
        expect(methodsCalled()[0]).toBe('evmGetAddress');
      });

      it('stops deriving unchecked chains after an unlock, which may open another seed', async () => {
        confirmUnlock();
        connector.callImpl
          .mockResolvedValueOnce({ address: evmFingerprintAddress })
          .mockResolvedValueOnce({ address: '0xEVM' })
          .mockRejectedValueOnce(lockedErr());
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [evmItem, uncheckedSolItem],
        });

        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(methodsCalled()).toEqual(['evmGetAddress', 'evmGetAddress', 'solGetAddress']);
      });

      it('ends the bundle when the device stays locked past the unlock retries', async () => {
        confirmUnlock();
        connector.callImpl.mockRejectedValue(lockedErr());
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [evmItem, { ...uncheckedSolItem, deviceId: solFingerprint }],
        });

        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceLocked },
        });
        expect(methodsCalled()).not.toContain('solGetAddress');
      });

      it('continues an onboarding bundle unlocked before any result', async () => {
        confirmUnlock();
        connector.callImpl
          .mockRejectedValueOnce(lockedErr())
          .mockResolvedValueOnce({ address: 'SOL' })
          .mockResolvedValueOnce({ address: solFingerprintAddress });
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [uncheckedSolItem],
        });

        expect(result).toMatchObject({
          success: true,
          payload: [{ success: true, payload: { address: 'SOL' } }],
        });
      });

      it('stops an onboarding bundle unlocked after a result, which may open another seed', async () => {
        confirmUnlock();
        connector.callImpl
          .mockResolvedValueOnce({ address: 'SOL' })
          .mockResolvedValueOnce({ address: solFingerprintAddress })
          .mockRejectedValueOnce(lockedErr());
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [uncheckedSolItem, { ...evmItem, deviceId: undefined }],
        });

        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(methodsCalled()).toEqual(['solGetAddress', 'solGetAddress', 'evmGetAddress']);
      });

      it('still derives an onboarding bundle that names no wallet', async () => {
        connector.callImpl
          .mockResolvedValueOnce({ address: 'SOL' })
          .mockResolvedValueOnce({ address: solFingerprintAddress });
        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [uncheckedSolItem],
        });

        expect(result).toMatchObject({ success: true, payload: [{ success: true }] });
      });
    });

    it('allNetworkGetAddress returns item failures when install runs out of memory', async () => {
      connector.callImpl
        .mockResolvedValueOnce({ address: evmFingerprintAddress })
        .mockRejectedValueOnce(makeAppNotInstalledErr('Ethereum'))
        .mockRejectedValueOnce(
          Object.assign(new Error('Not enough space'), {
            _tag: 'OutOfMemoryDAError',
          })
        )
        .mockResolvedValueOnce({ address: solFingerprintAddress })
        .mockRejectedValueOnce(makeAppNotInstalledErr('Solana'));

      await adapter.connectDevice('dev-1');
      const onInstall = jest.fn(() => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: true },
        });
      });
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, onInstall);

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        autoInstallApp: true,
        bundle: [
          evmItem,
          {
            network: 'sol',
            methodName: 'solGetAddress',
            path: "m/44'/501'/0'/0'",
            deviceId: solFingerprint,
          },
        ],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload).toHaveLength(2);
        expect(result.payload[0].success).toBe(false);
        expect(result.payload[0].payload?.code).toBe(HardwareErrorCode.DeviceOutOfMemory);
        expect(result.payload[1].success).toBe(false);
        expect(result.payload[1].payload?.code).toBe(HardwareErrorCode.DeviceOutOfMemory);
      }
      expect(onInstall).toHaveBeenCalledTimes(1);
      expect(methodsCalled()).toEqual([
        'evmGetAddress',
        'evmGetAddress',
        'installApp',
        'solGetAddress',
        'solGetAddress',
      ]);
    });

    it('allNetworkGetAddress aborts the entire bundle when the user declines app installation', async () => {
      // New behavior: any UserAborted during the bundle (install-decline,
      // BTC high-index decline, connect-cancel) fail-fasts the whole batch.
      // Subsequent items are NOT attempted — the user's "no" propagates.
      connector.callImpl
        .mockResolvedValueOnce({ masterFingerprint: btcFingerprint })
        .mockRejectedValueOnce(makeAppNotInstalledErr('Bitcoin'));

      await adapter.connectDevice('dev-1');
      const onInstall = jest.fn(() => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: false },
        });
      });
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, onInstall);

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        autoInstallApp: true,
        bundle: [
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/49'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          evmItem,
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload?.code).toBe(HardwareErrorCode.UserAborted);
      }
      expect(onInstall).toHaveBeenCalledTimes(1);
      // EVM item never runs after the BTC install decline.
      expect(methodsCalled()).toEqual(['btcGetMasterFingerprint', 'btcGetAddress']);
    });

    it('allNetworkGetAddress fail-fast survives a large bundle: only one prompt even with many follow-ups', async () => {
      // Sanity check that the bundle-wide abort holds regardless of how many
      // items would have followed — the user sees one prompt, says no, and
      // every remaining item (same network or not) is skipped.
      connector.callImpl
        .mockResolvedValueOnce({ masterFingerprint: btcFingerprint })
        .mockRejectedValueOnce(makeAppNotInstalledErr('Bitcoin'));

      await adapter.connectDevice('dev-1');
      const onInstall = jest.fn(() => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: false },
        });
      });
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, onInstall);

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        autoInstallApp: true,
        bundle: [
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/44'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/49'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/84'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/86'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          evmItem,
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload?.code).toBe(HardwareErrorCode.UserAborted);
      }
      expect(onInstall).toHaveBeenCalledTimes(1);
      // First BTC item triggers the prompt, every later item — including the
      // EVM one — is skipped.
      expect(methodsCalled()).toEqual(['btcGetMasterFingerprint', 'btcGetAddress']);
    });

    it('allNetworkGetAddress breaks the install loop when DMK reports success but app stays missing', async () => {
      // Sequence: BTC item 1 verify → main call AppNotInstalled → user
      // confirms → installApp resolves success → retry main call →
      // AppNotInstalled AGAIN (DMK lied). Loop guard fires: item 1 fails
      // with AppInstallVerifyFailed (no second prompt), bundle continues to
      // EVM normally. Note retry bypasses the fingerprint check so the
      // sequence has only one btcGetMasterFingerprint.
      connector.callImpl
        .mockResolvedValueOnce({ masterFingerprint: btcFingerprint })
        .mockRejectedValueOnce(makeAppNotInstalledErr('Bitcoin'))
        .mockResolvedValueOnce(undefined) // installApp resolves
        .mockRejectedValueOnce(makeAppNotInstalledErr('Bitcoin')) // retry: still missing
        .mockResolvedValueOnce({ address: evmFingerprintAddress })
        .mockResolvedValueOnce({ address: '0xABCD', path: "m/44'/60'/0'/0/0" });

      await adapter.connectDevice('dev-1');
      const onInstall = jest.fn(() => {
        adapter.uiResponse({
          type: UI_RESPONSE.RECEIVE_INSTALL_APP,
          payload: { confirmed: true },
        });
      });
      adapter.on(UI_REQUEST.REQUEST_INSTALL_APP, onInstall);

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        autoInstallApp: true,
        bundle: [
          {
            network: 'btc',
            methodName: 'btcGetAddress',
            path: "m/44'/0'/0'/0/0",
            deviceId: btcFingerprint,
          },
          evmItem,
        ],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload).toHaveLength(2);
        expect(result.payload[0].success).toBe(false);
        expect(result.payload[0].payload?.code).toBe(HardwareErrorCode.AppNotInstalled);
        expect(result.payload[0].payload?._tag).toBe(ERROR_TAG.AppInstallVerifyFailed);
        expect(result.payload[1].success).toBe(true);
      }
      expect(onInstall).toHaveBeenCalledTimes(1);
    });

    it('allNetworkGetAddress preserves normalized bundle params', async () => {
      connector.callImpl
        .mockResolvedValueOnce({ address: evmFingerprintAddress })
        .mockResolvedValueOnce({ address: '0xABCD', path: "m/44'/60'/0'/0/0" });

      await adapter.connectDevice('dev-1');

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        passphraseState: 'aabbccdd',
        useEmptyPassphrase: true,
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
            showOnDevice: true,
            customField: 'kept',
            deviceId: evmFingerprint,
          },
        ],
      });

      expect(result.success).toBe(true);
      const evmCall = connector.call.mock.calls.find(
        call =>
          call[1] === 'evmGetAddress' &&
          (call[2] as { customField?: unknown }).customField === 'kept'
      );
      expect(evmCall?.[2]).toMatchObject({
        network: 'evm',
        methodName: 'evmGetAddress',
        path: "m/44'/60'/0'/0/0",
        showOnDevice: true,
        chainId: 1,
        customField: 'kept',
      });
      expect(evmCall?.[2]).not.toHaveProperty('passphraseState');
      expect(evmCall?.[2]).not.toHaveProperty('useEmptyPassphrase');
    });

    it('allNetworkGetAddress verifies each item with its own chain fingerprint', async () => {
      const expectedAddress = '0xabcd000000000000000000000000000000000000';
      const expectedFingerprint = deriveDeviceFingerprint(expectedAddress);
      connector.callImpl
        .mockResolvedValueOnce({ address: expectedAddress })
        .mockResolvedValueOnce({ address: '0xBUNDLE', path: "m/44'/60'/0'/0/0" });

      await adapter.connectDevice('dev-1');

      const result = await adapter.allNetworkGetAddress('dev-1', 'wrong-global-device-id', {
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
            deviceId: expectedFingerprint,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(connector.call).toHaveBeenNthCalledWith(
        1,
        'session-abc',
        'evmGetAddress',
        expect.objectContaining({ path: "m/44'/60'/0'/0/0", showOnDevice: false })
      );
      expect(connector.call).toHaveBeenNthCalledWith(
        2,
        'session-abc',
        'evmGetAddress',
        expect.objectContaining({
          network: 'evm',
          methodName: 'evmGetAddress',
          path: "m/44'/60'/0'/0/0",
          deviceId: expectedFingerprint,
        })
      );
    });

    it('enqueues and opens the bundle cancel scope under the same queue key', async () => {
      // connectorCall, the bundle's cancel scope and cancel() all derive their
      // key from ledgerQueueKey. Let them drift and a cancel misses its target.
      const queue = (
        adapter as unknown as {
          _jobQueue: {
            enqueue: (deviceId: string, ...rest: unknown[]) => Promise<unknown>;
            createCancelScope: (key: string) => { signal: AbortSignal };
          };
        }
      )._jobQueue;
      const enqueue = jest.spyOn(queue, 'enqueue');
      const createCancelScope = jest.spyOn(queue, 'createCancelScope');

      connector.callImpl.mockResolvedValue({ address: '0xBUNDLE', path: "m/44'/60'/0'/0/0" });
      await adapter.connectDevice('dev-1');
      enqueue.mockClear();

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [
          { network: 'evm', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0", chainId: 1 },
        ],
      });

      expect(result.success).toBe(true);
      const expectedKey = ledgerQueueKey({ connectId: 'dev-1' });
      expect(createCancelScope).toHaveBeenCalledWith(expectedKey);
      expect(enqueue).toHaveBeenCalled();
      for (const call of enqueue.mock.calls) {
        expect(call[0]).toBe(expectedKey);
      }
    });

    it('derives the same queue key for an operation, a connectId and neither', () => {
      expect(ledgerQueueKey({ operationId: 'op-1', connectId: 'dev-1' })).toBe('op-1');
      expect(ledgerQueueKey({ connectId: 'dev-1' })).toBe('dev-1');
      expect(ledgerQueueKey({})).toBe('__ledger_default__');
    });

    it('cancel(connectId) reaches a bundle scope opened without an operationId', async () => {
      // A bundle called with a raw connectId opens its cancel scope under that
      // connectId. Between two items nothing is in the queue, so the scope is
      // all the cancel has left to land on, while cancel() resolves the
      // connectId to the operation that owns it. This drives that gap directly.
      await adapter.connectDevice('dev-1');

      const queue = (
        adapter as unknown as {
          _jobQueue: { createCancelScope: (key: string) => { signal: AbortSignal } };
        }
      )._jobQueue;
      const scope = queue.createCancelScope(ledgerQueueKey({ connectId: 'dev-1' }));

      adapter.cancel('dev-1');

      expect(scope.signal.aborted).toBe(true);
      expect((scope.signal.reason as { code?: number } | undefined)?.code).toBe(
        HardwareErrorCode.UserAborted
      );
    });

    it.each(['usb', 'ble'])(
      'allNetworkGetAddress over %s stops at top level when an item fingerprint mismatches',
      async transport => {
        Object.defineProperty(connector, 'connectionType', { value: transport });
        const wrongFingerprint = deriveDeviceFingerprint(
          '0x0000000000000000000000000000000000000001'
        );
        connector.callImpl
          .mockResolvedValueOnce({ address: evmFingerprintAddress })
          .mockResolvedValueOnce({ address: '0xSHOULD_NOT_RUN' });

        await adapter.connectDevice('dev-1');

        const result = await adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [
            { ...evmItem, deviceId: wrongFingerprint },
            { ...evmItem, path: "m/44'/60'/0'/0/1", deviceId: wrongFingerprint },
          ],
        });

        expect(result).toMatchObject({
          success: false,
          payload: { code: HardwareErrorCode.DeviceMismatch },
        });
        expect(methodsCalled()).toEqual(['evmGetAddress']);
      }
    );

    it('allNetworkGetAddress bootstraps and returns a chain fingerprint when an item has none', async () => {
      const expectedAddress = '0xabcd000000000000000000000000000000000000';
      const expectedFingerprint = deriveDeviceFingerprint(expectedAddress);
      connector.callImpl
        .mockResolvedValueOnce({ address: '0xBUNDLE', path: "m/44'/60'/0'/0/0" })
        .mockResolvedValueOnce({ address: expectedAddress });

      await adapter.connectDevice('dev-1');

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
          },
        ],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload[0].success).toBe(true);
        expect(result.payload[0].payload?.address).toBe('0xBUNDLE');
        expect(result.payload[0].payload?.deviceIdentity).toEqual({
          vendor: 'ledger',
          type: 'chainFingerprint',
          chain: 'evm',
          value: expectedFingerprint,
        });
        expect(result.payload[0].payload?.chainFingerprint).toBe(expectedFingerprint);
        expect(result.payload[0].payload?.chainFingerprintChain).toBe('evm');
      }
      expect(methodsCalled()).toEqual(['evmGetAddress', 'evmGetAddress']);
    });

    it('keeps batch address and identity calls on the known BLE connection', async () => {
      Object.defineProperty(connector, 'connectionType', { value: 'ble' });
      connector.callImpl.mockResolvedValue({ address: 'verified-address' });
      const result = await adapter.allNetworkGetAddress('stale-usb', '', {
        knownConnections: [{ transport: 'ble', connectId: 'dev-1' }],
        extra: { dbDeviceId: 'ledger-db' },
        allowDeviceSelection: false,
        bundle: [{ network: 'evm', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0" }],
      });
      expect(result.success).toBe(true);
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect(connector.connect).toHaveBeenCalledWith('dev-1');
      expect(connector.searchDevices).not.toHaveBeenCalled();
      for (const call of connector.callImpl.mock.calls) {
        expect(call[0]).toBe('session-abc');
        expect(call[2]).not.toHaveProperty('extra');
        expect(call[2]).not.toHaveProperty('knownConnections');
      }
    });

    it('does not reconnect for batch identity after a successful address loses its connection', async () => {
      connector.callImpl.mockImplementationOnce(async () => {
        connector._emit('device-disconnect', { connectId: 'dev-1' });
        return { address: 'verified-address' };
      });
      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [{ network: 'evm', methodName: 'evmGetAddress', path: "m/44'/60'/0'/0/0" }],
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.payload.code).toBe(HardwareErrorCode.DeviceMismatch);
      expect(connector.connect).toHaveBeenCalledTimes(1);
      expect(connector.callImpl).toHaveBeenCalledTimes(1);
    });

    it('pins all address and fingerprint calls to the common operation target', async () => {
      const expectedAddress = '0xabcd000000000000000000000000000000000000';
      connector.callImpl
        .mockResolvedValueOnce({ address: '0xBUNDLE', path: "m/44'/60'/0'/0/0" })
        .mockResolvedValueOnce({ address: expectedAddress });
      const operationId = await connectOperation();

      const result = await adapter.allNetworkGetAddress('stale-or-unrelated-connect-id', '', {
        operationId,
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(connector.call.mock.calls.every(call => call[0] === 'session-abc')).toBe(true);
      expect(connector.connect).toHaveBeenCalledTimes(1);
    });

    it('rejects conflicting positional and common operation ids before device I/O', async () => {
      const operationId = await connectOperation();
      jest.clearAllMocks();

      const result = await adapter.allNetworkGetAddress(operationId, '', {
        operationId: createHardwareOperationId('ledger'),
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
          },
        ],
      });

      expect(result.success).toBe(false);
      if (!result.success) expect(result.payload.code).toBe(HardwareErrorCode.InvalidParams);
      expect(connector.call).not.toHaveBeenCalled();
      expect(connector.connect).not.toHaveBeenCalled();
    });

    it('allNetworkGetAddress reuses a bootstrapped fingerprint for later items on the same chain', async () => {
      const expectedAddress = '0xabcd000000000000000000000000000000000000';
      const expectedFingerprint = deriveDeviceFingerprint(expectedAddress);
      connector.callImpl
        .mockResolvedValueOnce({ address: '0xBUNDLE1', path: "m/44'/60'/0'/0/0" })
        .mockResolvedValueOnce({ address: expectedAddress })
        .mockResolvedValueOnce({ address: expectedAddress })
        .mockResolvedValueOnce({ address: '0xBUNDLE2', path: "m/44'/60'/0'/0/1" });

      await adapter.connectDevice('dev-1');

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/0",
            chainId: 1,
          },
          {
            network: 'evm',
            methodName: 'evmGetAddress',
            path: "m/44'/60'/0'/0/1",
            chainId: 1,
          },
        ],
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload).toHaveLength(2);
        expect(result.payload[0].success).toBe(true);
        expect(result.payload[0].payload?.deviceIdentity).toEqual({
          vendor: 'ledger',
          type: 'chainFingerprint',
          chain: 'evm',
          value: expectedFingerprint,
        });
        expect(result.payload[0].payload?.chainFingerprint).toBe(expectedFingerprint);
        expect(result.payload[1].success).toBe(true);
        expect(result.payload[1].payload?.deviceIdentity).toEqual({
          vendor: 'ledger',
          type: 'chainFingerprint',
          chain: 'evm',
          value: expectedFingerprint,
        });
        expect(result.payload[1].payload?.chainFingerprint).toBe(expectedFingerprint);
      }
      expect(methodsCalled()).toEqual([
        'evmGetAddress',
        'evmGetAddress',
        'evmGetAddress',
        'evmGetAddress',
      ]);
    });

    it('allNetworkGetAddress adds Ledger coin params for supported BTC fork networks inside the adapter', async () => {
      connector.callImpl
        .mockResolvedValueOnce({ masterFingerprint: btcFingerprint })
        .mockResolvedValueOnce({ xpub: 'xpub-ltc', path: "m/84'/2'/0'" });

      await adapter.connectDevice('dev-1');

      const result = await adapter.allNetworkGetAddress('dev-1', '', {
        bundle: [
          {
            network: 'ltc',
            methodName: 'btcGetPublicKey',
            path: "m/84'/2'/0'",
            deviceId: btcFingerprint,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(connector.call).toHaveBeenCalledWith(
        'session-abc',
        'btcGetPublicKey',
        expect.objectContaining({
          network: 'ltc',
          methodName: 'btcGetPublicKey',
          path: "m/84'/2'/0'",
          coin: 'Litecoin',
        })
      );
    });

    it('allNetworkGetAddress returns item failure for Dogecoin on Ledger without calling connector', async () => {
      await adapter.connectDevice('dev-1');

      await expect(
        adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [
            {
              network: 'doge',
              methodName: 'btcGetPublicKey',
              path: "m/44'/3'/0'",
            },
          ],
        })
      ).resolves.toEqual({
        success: true,
        payload: [
          expect.objectContaining({
            network: 'doge',
            methodName: 'btcGetPublicKey',
            path: "m/44'/3'/0'",
            success: false,
            payload: {
              code: HardwareErrorCode.ChainNotSupported,
              error: 'Ledger allNetwork does not support Dogecoin',
            },
          }),
        ],
      });
      expect(connector.call).not.toHaveBeenCalled();
    });

    it('allNetworkGetAddress returns item failure for unsupported method without throwing', async () => {
      await adapter.connectDevice('dev-1');

      await expect(
        adapter.allNetworkGetAddress('dev-1', '', {
          bundle: [
            {
              network: 'doge',
              methodName: 'dogeGetAddress' as never,
              path: "m/44'/3'/0'",
            },
          ],
        })
      ).resolves.toEqual({
        success: true,
        payload: [
          expect.objectContaining({
            network: 'doge',
            methodName: 'dogeGetAddress',
            path: "m/44'/3'/0'",
            success: false,
            payload: {
              code: HardwareErrorCode.InvalidParams,
              error: 'Unsupported allNetwork method: dogeGetAddress',
            },
          }),
        ],
      });
      expect(connector.call).not.toHaveBeenCalled();
    });
  });

  describe('app management', () => {
    it('listInstalledApps routes through connector.call with listInstalledApps method', async () => {
      connector.callImpl.mockResolvedValueOnce([
        {
          versionName: 'Bitcoin',
          versionId: 1,
          version: '2.4.1',
          versionDisplayName: 'Bitcoin',
          description: 'BTC app',
          icon: null,
          bytes: 12345,
          currencyId: 'bitcoin',
          isDevTools: false,
        },
      ]);
      await adapter.connectDevice('dev-1');
      const result = await adapter.listInstalledApps('dev-1');

      expect(connector.call).toHaveBeenCalledWith('session-abc', 'listInstalledApps', {});
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.payload[0].versionName).toBe('Bitcoin');
      }
    });

    it('listAvailableApps routes through connector.call with listAvailableApps method', async () => {
      connector.callImpl.mockResolvedValueOnce([]);
      await adapter.connectDevice('dev-1');
      const result = await adapter.listAvailableApps('dev-1');

      expect(connector.call).toHaveBeenCalledWith('session-abc', 'listAvailableApps', {});
      expect(result.success).toBe(true);
    });

    it('installApp passes appName through params (no function refs)', async () => {
      connector.callImpl.mockResolvedValueOnce(undefined);
      await adapter.connectDevice('dev-1');
      const result = await adapter.installApp('dev-1', 'Cardano');

      expect(result.success).toBe(true);
      const [sessionId, method, params] = connector.call.mock.calls[0];
      expect(sessionId).toBe('session-abc');
      expect(method).toBe('installApp');
      expect(params).toEqual({ appName: 'Cardano' });
      // Params must be serializable — no function refs may cross the connector
      // boundary (would be dropped by IHardwareBridge structured-clone / JSON).
      for (const value of Object.values(params as Record<string, unknown>)) {
        expect(typeof value).not.toBe('function');
      }
    });

    it('forwards connector AppInstallProgress ui-event with connectId re-keyed from sessionId', async () => {
      connector.callImpl.mockResolvedValueOnce(undefined);
      const events: unknown[] = [];
      adapter.on('ui-event', evt => {
        if (evt.type === EConnectorInteraction.AppInstallProgress) {
          events.push(evt);
        }
      });

      await adapter.connectDevice('dev-1');
      // Simulate the connector emitting progress mid-install.
      connector._emit('ui-event', {
        type: EConnectorInteraction.AppInstallProgress,
        payload: {
          sessionId: 'session-abc',
          appName: 'Cardano',
          progress: 0.5,
        },
      });
      await adapter.installApp('dev-1', 'Cardano');

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        type: EConnectorInteraction.AppInstallProgress,
        payload: { connectId: 'dev-1', appName: 'Cardano', progress: 0.5 },
      });
    });

    it('drops AppInstallProgress events with no matching session', async () => {
      const events: unknown[] = [];
      adapter.on('ui-event', evt => {
        if (evt.type === EConnectorInteraction.AppInstallProgress) {
          events.push(evt);
        }
      });

      // No connectDevice() called → _sessions is empty → forwarder drops.
      connector._emit('ui-event', {
        type: EConnectorInteraction.AppInstallProgress,
        payload: {
          sessionId: 'stale-session',
          appName: 'Cardano',
          progress: 0.1,
        },
      });

      expect(events).toHaveLength(0);
    });

    it('installApp surfaces connector errors as failure response', async () => {
      connector.callImpl.mockRejectedValueOnce(
        Object.assign(new Error('Allow secure connection rejected'), {
          code: HardwareErrorCode.UserAborted,
        })
      );
      await adapter.connectDevice('dev-1');
      const result = await adapter.installApp('dev-1', 'Cardano');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.payload.code).toBe(HardwareErrorCode.UserAborted);
      }
    });
  });
});

/**
 * Type-only: Ledger's public method signature must not accept Trezor's
 * structured-fields shape — Ledger signs a whole RLP (`serializedTx`).
 */
function typeOnlyLedgerEvmSignTxShape(adapter: LedgerAdapter) {
  void adapter.evmSignTransaction('connect-1', 'device-1', {
    path: "m/44'/60'/0'/0/0",
    chainId: 1,
    // @ts-expect-error Ledger requires serializedTx; structured fields are Trezor-only.
    nonce: '0x1',
    // @ts-expect-error Ledger requires serializedTx; structured fields are Trezor-only.
    gasLimit: '0x5208',
  });
}
void typeOnlyLedgerEvmSignTxShape;
