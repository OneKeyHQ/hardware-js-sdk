import { EDeviceType, ERRORS, HardwareErrorCode, createDeferred } from '@onekeyfe/hd-shared';
import { DeviceType, TRANSPORT_EVENT } from '@onekeyfe/hd-transport';

import {
  PRE_PENDING_CALL_TIMEOUT_MS,
  cancel,
  getPostCallPendingPromise,
  initConnector,
  initCore,
  isDeviceIdentityMismatchError,
  isMissingDetectedProtocolV2Error,
  isRetryableBleConnectionError,
  isRetryableBleProtocolV2ProbeError,
  resolveBleConnectProtocol,
} from '../src/core';
import { DataManager } from '../src/data-manager';
import { isBleConnect } from '../src/utils';
import GetDeviceState from '../src/api/GetDeviceState';
import DeviceVerify from '../src/api/device/DeviceVerify';
import TransportManager from '../src/data-manager/TransportManager';
import { Device, USER_CANCEL_ACTION_TIMEOUT_MS } from '../src/device/Device';
import DeviceConnector from '../src/device/DeviceConnector';
import { cancelDeviceInPrompt, cancelDeviceWithInitialize } from '../src/device/DeviceCommands';
import { DevicePool } from '../src/device/DevicePool';
import { CORE_EVENT, DEVICE, IFRAME } from '../src/events';
import { PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE } from '../src/protocols/protocol-v2';
import {
  ProtocolV2UiInteractionCoordinator,
  resolveProtocolV2UiInteraction,
} from '../src/protocols/protocol-v2/uiInteraction';

import type Core from '../src/core';
import type { CoreMessage } from '../src/events';
import type { KnownDevice } from '../src/types';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0-test'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0-test/',
}));

const createInitializedDevice = (protocol: 'V1' | 'V2') => {
  const device = Device.fromDescriptor({
    id: 'ble-discovery-id',
    path: 'ble-discovery-id',
    commType: 'ble',
    protocolType: protocol,
  } as never);
  device.mainId = 'ble-connect-id';
  device.features = {
    protocol,
    deviceType: protocol === 'V2' ? 'pro2' : 'classic',
    firmwareType: 'universal',
    deviceId: 'wallet-device-id',
    serialNo: 'SERIAL-001',
    label: 'OneKey Test',
    bleName: 'OneKey Test BLE',
    capabilities: [],
    mode: 'normal',
    initialized: true,
    bootloaderMode: false,
    firmwareVersion: '1.2.3',
    bootloaderVersion: '1.0.0',
    boardVersion: '1.0.0',
    bleVersion: '2.3.4',
  } as never;
  return device;
};

describe('public device lifecycle events', () => {
  let core: Core | undefined;

  beforeEach(() => {
    DevicePool.resetState();
    jest.spyOn(TransportManager, 'load').mockImplementation();
    TransportManager.transport = {
      stop: jest.fn().mockResolvedValue(undefined),
    } as never;
  });

  afterEach(async () => {
    await core?.dispose();
    core = undefined;
    DataManager.setActiveCommType(undefined);
    jest.restoreAllMocks();
  });

  test.each([
    ['react-native', 'V2', EDeviceType.Pro2, true],
    ['react-native', 'V2', EDeviceType.Neo, true],
    ['desktop-web-ble', 'V2', EDeviceType.Pro2, true],
    ['desktop-web-ble', 'V2', EDeviceType.Neo, true],
    ['react-native', 'V1', EDeviceType.Pro, false],
    ['desktop-web-ble', 'V1', EDeviceType.Touch, false],
    ['react-native', 'V1', EDeviceType.Pro2, false],
    ['react-native', 'V2', EDeviceType.Unknown, false],
    ['desktop-webusb', 'V2', EDeviceType.Pro2, false],
    ['lowlevel', 'V2', EDeviceType.Neo, false],
  ] as const)(
    'releases the task with keepSession=false and retains only intended BLE links: %s / %s / %s',
    async (env, protocol, deviceType, retainBleLink) => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice(protocol);
      device.features = { ...device.features, deviceType } as never;
      device.originalDescriptor.session = device.mainId;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      const release = jest.fn().mockResolvedValue(true);
      const disconnect = jest.fn().mockResolvedValue(undefined);
      device.deviceConnector = { release, disconnect } as never;
      const commands = {
        disposed: false,
        dispose: jest.fn(() => {
          commands.disposed = true;
          return Promise.resolve();
        }),
        cancel: jest.fn().mockResolvedValue(undefined),
      };
      device.commands = commands as never;

      await device.release();

      if (retainBleLink) {
        expect(release).toHaveBeenCalledWith(device.mainId, false, false, { retainLink: true });
      } else {
        expect(release).toHaveBeenCalledWith(device.mainId, false, false);
      }
      expect(device.hasDeviceAcquire()).toBe(false);
      expect(commands.disposed).toBe(true);
      expect(device.keepSession).toBe(false);

      await device.interruptionFromUser();
      expect(disconnect).toHaveBeenCalledTimes(retainBleLink ? 0 : 1);
    }
  );

  test.each([EDeviceType.Pro2, EDeviceType.Neo])(
    'forwards keepSession=true alongside retainLink when %s has an active session on desktop-web-ble',
    async deviceType => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('desktop-web-ble' as never);
      const device = createInitializedDevice('V2');
      device.features = { ...device.features, deviceType } as never;
      device.keepSession = true;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      const release = jest.fn().mockResolvedValue(true);
      device.deviceConnector = {
        release,
        disconnect: jest.fn().mockResolvedValue(undefined),
      } as never;
      device.commands = {
        disposed: false,
        dispose: jest.fn().mockResolvedValue(undefined),
        cancel: jest.fn().mockResolvedValue(undefined),
      } as never;

      await device.release();

      expect(release).toHaveBeenCalledWith(device.mainId, false, true, { retainLink: true });
    }
  );

  test('still disconnects when setup is cancelled after a kept-alive release', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const pendingAcquire = createDeferred<{ uuid: string; protocolType: 'V2' }>();
    const release = jest.fn().mockResolvedValue(true);
    const disconnect = jest.fn().mockResolvedValue(undefined);
    device.deviceConnector = {
      release,
      disconnect,
      acquire: jest.fn(() => pendingAcquire.promise),
    } as never;
    device.commands = {
      disposed: true,
      dispose: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn().mockResolvedValue(undefined),
    } as never;
    await device.release();
    device.beginConnectionAttempt();
    const acquiring = device.acquire('V2');

    await device.interruptionFromUser();
    expect(disconnect).toHaveBeenCalledWith(device.mainId);
    pendingAcquire.resolve({ uuid: 'late-kept-alive-session', protocolType: 'V2' });
    await expect(acquiring).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(disconnect).toHaveBeenLastCalledWith('late-kept-alive-session');
  });

  test.each(['release failure', 'disconnect event'])(
    'does not treat %s as a kept-alive connection',
    async reason => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const device = createInitializedDevice('V2');
      const release = jest.fn().mockResolvedValue(true);
      if (reason === 'release failure') release.mockRejectedValueOnce(new Error('release failed'));
      const disconnect = jest.fn().mockResolvedValue(undefined);
      device.deviceConnector = { release, disconnect } as never;
      device.commands = {
        disposed: true,
        dispose: jest.fn().mockResolvedValue(undefined),
        cancel: jest.fn().mockResolvedValue(undefined),
      } as never;
      await device.release();
      if (reason === 'disconnect event') device.markTransportDisconnected();

      await device.interruptionFromUser();

      expect(disconnect).toHaveBeenCalledWith(device.mainId);
    }
  );

  test.each(['V1', 'V2'] as const)(
    'preserves the %s acknowledged result and waits for release before the next acquire',
    async protocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
      const device = createInitializedDevice(protocol);
      jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);
      const acquire = jest.spyOn(device, 'acquire').mockResolvedValue(undefined);
      jest.spyOn(device, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(device, 'hasUnexpectedMode').mockReturnValue(undefined);
      jest.spyOn(device, 'getCurrentMethodVersionRange').mockReturnValue({} as never);
      device.commands = { disposed: false, dispose: jest.fn(), checkDisposed: jest.fn() } as never;
      const methodRun = jest.spyOn(GetDeviceState.prototype, 'run').mockResolvedValue({} as never);
      const releaseGate = createDeferred<void>();
      const release = jest.spyOn(device, 'release').mockReturnValue(releaseGate.promise);
      core = initCore();
      const call = (id: number) =>
        core!.handleMessage({
          id,
          event: IFRAME.CALL,
          type: IFRAME.CALL,
          payload: {
            method: 'getDeviceState',
            connectId: 'release-device',
            connectProtocol: protocol,
          },
        } as CoreMessage);
      await expect(call(301)).resolves.toMatchObject({ success: true });
      const nextCall = call(302);
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      try {
        expect(methodRun).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledTimes(1);
        expect(acquire).toHaveBeenCalledTimes(1);
      } finally {
        releaseGate.resolve();
      }
      await expect(nextCall).resolves.toMatchObject({ success: true });
      expect(acquire).toHaveBeenCalledTimes(2);
    }
  );

  test('react-native-usb is a USB transport, not BLE, and react-native-combined follows activeCommType', () => {
    expect(DataManager.isBleConnect('react-native-usb')).toBe(false);
    expect(DataManager.isBleConnect('react-native')).toBe(true);
    expect(isBleConnect('react-native-usb')).toBe(false);
    expect(isBleConnect('react-native')).toBe(true);
    expect(isBleConnect('lowlevel')).toBe(true);

    DataManager.setActiveCommType(undefined);
    expect(DataManager.getActiveCommType()).toBeUndefined();
    expect(DataManager.isBleConnect('react-native-combined')).toBe(false);
    expect(isBleConnect('react-native-combined')).toBe(false);

    DataManager.setActiveCommType('usb');
    expect(DataManager.getActiveCommType()).toBe('usb');
    expect(DataManager.isBleConnect('react-native-combined')).toBe(false);
    expect(isBleConnect('react-native-combined')).toBe(false);

    DataManager.setActiveCommType('ble');
    expect(DataManager.getActiveCommType()).toBe('ble');
    expect(DataManager.isBleConnect('react-native-combined')).toBe(true);
    expect(isBleConnect('react-native-combined')).toBe(true);
  });

  test('Device prefers originalDescriptor.commType over env-global activeCommType', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-combined' as never);

    // USB device remains non-BLE even when activeCommType defaults to/flips to ble.
    DataManager.setActiveCommType('ble');
    const usbDevice = Device.fromDescriptor({
      id: 'SN-USB-1',
      path: 'SN-USB-1',
      commType: 'usb',
      protocolType: 'V2',
    } as never);
    usbDevice.mainId = 'SN-USB-1';
    usbDevice.originalDescriptor.session = 'SN-USB-1';
    usbDevice.features = {
      protocol: 'V2',
      deviceType: 'pro2',
      serialNo: 'SN-USB-1',
      mode: 'normal',
      initialized: true,
    } as never;
    (usbDevice as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    expect(usbDevice.hasDeviceAcquire()).toBe(true);
    expect(usbDevice.isUsedHere()).toBe(true);
    expect(usbDevice.toMessageObject()?.commType).toBe('usb');
    expect(usbDevice.toMessageObject()?.connectId).toBe('SN-USB-1');

    const usbRelease = jest.fn().mockResolvedValue(undefined);
    usbDevice.deviceConnector = { release: usbRelease } as never;
    usbDevice.commands = {
      disposed: false,
      dispose: jest.fn(),
    } as never;
    await usbDevice.release();
    expect(usbRelease).toHaveBeenCalledWith('SN-USB-1', false, false);

    // BLE device remains BLE even when activeCommType flips to usb.
    DataManager.setActiveCommType('usb');
    const bleDevice = createInitializedDevice('V2');
    bleDevice.features = { ...bleDevice.features, deviceType: EDeviceType.Pro2 } as never;
    (bleDevice as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    const bleRelease = jest.fn().mockResolvedValue(undefined);
    bleDevice.deviceConnector = { release: bleRelease } as never;
    bleDevice.commands = {
      disposed: false,
      dispose: jest.fn(),
    } as never;
    expect(bleDevice.toMessageObject()?.commType).toBe('ble');
    expect(bleDevice.toMessageObject()?.connectId).toBe('ble-connect-id');
    await bleDevice.release();
    expect(bleRelease).toHaveBeenCalledWith('ble-connect-id', false, true);
  });

  test.each([
    ['webusb', EDeviceType.Pro2],
    ['desktop-webusb', EDeviceType.Pro2],
    ['node-usb', EDeviceType.Neo],
    ['react-native-usb', EDeviceType.Pro2],
    ['react-native-combined', EDeviceType.Pro2],
  ] as const)('waits one second after %s signing on %s', async (env, deviceType) => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
    if (env === 'react-native-combined') {
      DataManager.setActiveCommType('usb');
    }
    const cooldown = createDeferred<void>();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay) => {
      cooldown.promise.then(() => callback());
      return 0 as never;
    });
    const cleanup = createDeferred<void>();
    const pending = getPostCallPendingPromise(
      { name: 'evmSignTransaction' } as never,
      {
        getCurrentDeviceType: () => deviceType,
        waitForRunCleanup: () => cleanup.promise,
      } as never
    );
    let settled = false;
    pending.then(() => {
      settled = true;
    });

    cleanup.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    cooldown.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  test.each([
    ['react-native', EDeviceType.Pro2, 'evmSignTransaction'],
    ['react-native-combined', EDeviceType.Pro2, 'evmSignTransaction'],
    ['react-native-usb', EDeviceType.Classic, 'evmSignTransaction'],
    ['webusb', EDeviceType.Classic, 'evmSignTransaction'],
    ['webusb', EDeviceType.Pro2, 'evmGetAddress'],
  ] as const)('does not add a signing cooldown for %s, %s, %s', async (env, deviceType, name) => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
    if (env === 'react-native-combined') {
      DataManager.setActiveCommType('ble');
    }
    const cleanup = createDeferred<void>();
    const pending = getPostCallPendingPromise(
      { name } as never,
      {
        getCurrentDeviceType: () => deviceType,
        waitForRunCleanup: () => cleanup.promise,
      } as never
    );

    expect(pending).toBe(cleanup.promise);
    cleanup.resolve();
    await expect(pending).resolves.toBeUndefined();
  });

  test('prefers Protocol V2 only when the method contract is explicitly V2-only', () => {
    const createMethod = (protocols: readonly ('V1' | 'V2')[], connectProtocol?: 'V1' | 'V2') =>
      ({
        payload: { connectProtocol },
        getSupportedProtocols: () => protocols,
      } as never);

    expect(resolveBleConnectProtocol(createMethod(['V2']))).toBe('V2');
    expect(resolveBleConnectProtocol(createMethod(['V1']))).toBeUndefined();
    expect(resolveBleConnectProtocol(createMethod(['V1', 'V2']))).toBeUndefined();
    expect(resolveBleConnectProtocol(createMethod(['V2'], 'V1'))).toBe('V1');
  });

  test('registers the shared device lifecycle listeners exactly once', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    core = initCore();
    initConnector();

    for (const id of ['first-call', 'second-call']) {
      await core.handleMessage({
        id,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: { method: 'clearSessionCache' },
      } as CoreMessage);
    }

    expect(DevicePool.emitter.listenerCount(DEVICE.CONNECT)).toBe(1);
    expect(DevicePool.emitter.listenerCount(DEVICE.DISCONNECT)).toBe(1);
  });

  test('isolates pending cancellation cleanup by connect id and waits for every cleanup', async () => {
    core = initCore();
    const context = (core as any).getCoreContext();
    const firstCleanup = createDeferred<void>();
    const replacementCleanup = createDeferred<void>();

    context.setPrePendingCallPromise('device-a', firstCleanup.promise);

    expect(context.getPrePendingCallPromise('device-a')).toBe(firstCleanup.promise);
    expect(context.getPrePendingCallPromise('device-b')).toBeUndefined();

    context.setPrePendingCallPromise('device-a', replacementCleanup.promise);
    const combined = context.getPrePendingCallPromise('device-a');
    context.removePrePendingCallPromise('device-a', firstCleanup.promise);

    expect(context.getPrePendingCallPromise('device-a')).toBe(combined);
    let drained = false;
    combined.then(() => {
      drained = true;
    });
    replacementCleanup.resolve();
    await Promise.resolve();
    expect(drained).toBe(false);
    firstCleanup.resolve();
    await combined;
    expect(drained).toBe(true);
  });

  test('cancels only requests associated with the requested connect id', () => {
    core = initCore();
    const context = (core as any).getCoreContext();
    const deviceA = {
      mainId: 'transport-session-a',
      getConnectId: jest.fn(() => 'serial-a'),
      interruptionFromUser: jest.fn().mockResolvedValue(undefined),
    };
    const deviceB = {
      mainId: 'device-b',
      getConnectId: jest.fn(() => 'serial-b'),
      interruptionFromUser: jest.fn().mockResolvedValue(undefined),
    };
    const taskA = context.requestQueue.createTask({
      responseID: 101,
      connectId: '',
      device: deviceA,
    } as never);
    const taskB = context.requestQueue.createTask({
      responseID: 102,
      connectId: 'device-b',
      device: deviceB,
    } as never);
    const signalA = taskA.abortController?.signal;
    const signalB = taskB.abortController?.signal;

    cancel(context, 'serial-a');

    expect(signalA?.aborted).toBe(true);
    expect(context.requestQueue.getTask(taskA.id)).toBeUndefined();
    expect(signalB?.aborted).toBe(false);
    expect(context.requestQueue.getTask(taskB.id)).toBe(taskB);
    expect(deviceA.interruptionFromUser).toHaveBeenCalledTimes(1);
    expect(deviceB.interruptionFromUser).not.toHaveBeenCalled();
  });

  test.each(['callback', 'cleanup'] as const)(
    'cancels a request waiting for %s before acquire',
    async phase => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const acquire = jest.spyOn(Device.prototype, 'acquire').mockResolvedValue(undefined);
      core = initCore();
      const context = (core as any).getCoreContext();
      const gate = createDeferred<void>();
      const connectId = `queued-${phase}`;
      if (phase === 'callback') context.registerCallbackTask(connectId, gate);
      else context.setPrePendingCallPromise(connectId, gate.promise);
      const result = core.handleMessage({
        id: 201,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: { method: 'getDeviceState', connectId, connectProtocol: 'V2' },
      } as CoreMessage);
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(context.requestQueue.getRequestTasksIdByConnectId(connectId)).toHaveLength(1);
      cancel(context, connectId);
      await expect(result).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.CallQueueActionCancelled },
      });
      gate.resolve();
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(context.requestQueue.getRequestTasksId()).toHaveLength(0);
    }
  );

  test.each([
    ['V1', 'callback'],
    ['V1', 'cleanup'],
    ['V2', 'callback'],
    ['V2', 'cleanup'],
  ] as const)(
    'does not run a cancelled %s request waiting for %s after acquire',
    async (protocol, phase) => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
      const device = createInitializedDevice(protocol);
      jest.spyOn(Device, 'fromDescriptor').mockReturnValue(device);
      const acquire = jest.spyOn(device, 'acquire').mockResolvedValue(undefined);
      jest.spyOn(device, 'hasUnexpectedMode').mockReturnValue(undefined);
      jest.spyOn(device, 'getCurrentMethodVersionRange').mockReturnValue({} as never);
      device.commands = { disposed: false, dispose: jest.fn(), checkDisposed: jest.fn() } as never;
      const deviceRun = jest.spyOn(device, 'run');
      core = initCore();
      const context = (core as any).getCoreContext();
      const gate = createDeferred<void>();
      const connectId = `post-acquire-${protocol}-${phase}`;
      jest.spyOn(device, 'initialize').mockImplementation(() => {
        if (phase === 'callback') context.registerCallbackTask(connectId, gate);
        else context.setPrePendingCallPromise(connectId, gate.promise);
        return Promise.resolve();
      });

      const result = core.handleMessage({
        id: 203,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: { method: 'getDeviceState', connectId, connectProtocol: protocol },
      } as CoreMessage);
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(deviceRun).not.toHaveBeenCalled();

      cancel(context, connectId);
      await expect(result).resolves.toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.CallQueueActionCancelled },
      });
      gate.resolve();
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(deviceRun).not.toHaveBeenCalled();
    }
  );

  test('clears the cleanup barrier when its deadline expires', async () => {
    const realSetTimeout = setTimeout;
    const cleanupDeadline = createDeferred<() => void>();
    jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === PRE_PENDING_CALL_TIMEOUT_MS) cleanupDeadline.resolve(() => callback(...args));
      return realSetTimeout(callback, delay, ...args);
    });
    {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const acquire = jest.spyOn(Device.prototype, 'acquire').mockResolvedValue(undefined);
      core = initCore();
      const context = (core as any).getCoreContext();
      const gate = createDeferred<void>();
      context.setPrePendingCallPromise('draining-device', gate.promise);
      const result = core.handleMessage({
        id: 202,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: { method: 'getDeviceState', connectId: 'draining-device', connectProtocol: 'V2' },
      } as CoreMessage);
      const expireCleanupDeadline = await cleanupDeadline.promise;
      cancel(context, 'draining-device');
      expireCleanupDeadline();
      await expect(result).resolves.toBeDefined();
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(context.getPrePendingCallPromise('draining-device')).toBeUndefined();
      gate.resolve();
    }
  });

  test.each(['V1', 'V2'] as const)(
    'keeps repeated and late %s cancellation scoped to the old commands',
    async protocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const device = createInitializedDevice(protocol);
      const gate = createDeferred<void>();
      const oldCancel = jest.fn().mockResolvedValue(undefined);
      device.commands = { cancel: oldCancel } as never;
      device.setCancelableAction(() => gate.promise);
      const first = device.interruptionFromUser();
      expect(device.interruptionFromUser()).toBe(first);
      device.beginConnectionAttempt();
      const newCancel = jest.fn();
      const newRun = createDeferred<void>();
      const rejected = jest.spyOn(newRun, 'reject');
      device.commands = { cancel: newCancel } as never;
      device.runPromise = newRun;
      const newAction = jest.fn().mockResolvedValue(undefined);
      device.setCancelableAction(newAction);
      gate.resolve();
      await first;
      expect(oldCancel).toHaveBeenCalledTimes(1);
      expect(newCancel).not.toHaveBeenCalled();
      expect(rejected).not.toHaveBeenCalled();
      newRun.promise.catch(() => undefined);
      await device.interruptionFromUser();
      expect(newAction).toHaveBeenCalledTimes(1);
    }
  );

  test('aborts every request before cancel-all rejects WebUSB tasks', () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as never);
    core = initCore();
    const context = (core as any).getCoreContext();
    const task = context.requestQueue.createTask({
      responseID: 103,
      connectId: 'webusb-device',
    } as never);
    const signal = task.abortController?.signal;

    cancel(context);

    expect(signal?.aborted).toBe(true);
    expect(context.requestQueue.getTask(task.id)).toBeUndefined();
  });

  test('keeps shared device lifecycle listeners across a device cache reset', () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    core = initCore();
    initConnector();
    const messages: CoreMessage[] = [];
    core.on(CORE_EVENT, message => messages.push(message));
    const device = createInitializedDevice('V2');

    DevicePool.resetState();
    DevicePool.emitter.emit(DEVICE.CONNECT, device);
    DevicePool.emitter.emit(DEVICE.DISCONNECT, device);

    expect(messages.filter(message => message.type === DEVICE.CONNECT)).toHaveLength(1);
    expect(messages.filter(message => message.type === DEVICE.DISCONNECT)).toHaveLength(1);
  });

  test('uses a verified cached protocol as a strict expected protocol', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = Device.fromDescriptor({
      id: 'ble-id',
      path: 'ble-id',
      commType: 'ble',
      protocolType: 'V1',
    } as never);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'ble-id', protocolType: 'V1' });
    device.deviceConnector = { acquire } as never;

    await device.acquire();

    expect(acquire).toHaveBeenCalledWith('ble-id', undefined, true, 'V1', undefined, undefined);
    expect(device.getProtocol()).toBe('V1');
    expect(device.originalDescriptor.protocolType).toBe('V1');
  });

  test('bypasses a cached protocol only for explicit active detection', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = Device.fromDescriptor({
      id: 'ble-id',
      path: 'ble-id',
      commType: 'ble',
      protocolType: 'V1',
    } as never);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'ble-id', protocolType: 'V2' });
    device.deviceConnector = { acquire } as never;

    await device.acquire(undefined, { forceProtocolDetection: true });

    // Explicit active detection forwards forceProtocolDetection so the
    // transport bypasses its protocol cache.
    expect(acquire).toHaveBeenCalledWith('ble-id', undefined, true, undefined, undefined, true);
    expect(device.getProtocol()).toBe('V2');
    expect(device.originalDescriptor.protocolType).toBe('V2');
  });

  test('forwards onlyConnectBleDevice and abortSignal through Device.acquire into BLE transport', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const abortController = new AbortController();
    const device = Device.fromDescriptor({
      id: 'ble-id',
      path: 'ble-id',
      commType: 'ble',
    } as never);
    const transportAcquire = jest.fn().mockResolvedValue({ uuid: 'ble-id', protocolType: 'V1' });
    const connector = new DeviceConnector();
    jest.spyOn(connector as any, 'getActiveTransport').mockReturnValue({
      acquire: transportAcquire,
      getProtocolType: () => 'V1',
    });
    device.deviceConnector = connector;

    await device.acquire(undefined, {
      onlyConnectBleDevice: true,
      abortSignal: abortController.signal,
    });

    expect(transportAcquire).toHaveBeenCalledWith(
      expect.objectContaining({
        uuid: 'ble-id',
        onlyConnectBleDevice: true,
        abortSignal: abortController.signal,
      })
    );
  });

  test('does not reuse a stale protocol when active detection returns no protocol', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = Device.fromDescriptor({
      id: 'ble-id',
      path: 'ble-id',
      commType: 'ble',
      protocolType: 'V1',
    } as never);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'ble-id' });
    const release = jest.fn().mockResolvedValue(undefined);
    device.deviceConnector = { acquire, release } as never;
    await expect(
      device.acquire(undefined, {
        forceProtocolDetection: true,
        throwOnRunPromiseError: true,
      })
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.RuntimeError });
    expect(device.originalDescriptor.protocolType).toBe('V1');
    expect(device.hasDeviceAcquire()).toBe(false);
    expect(release).toHaveBeenCalledWith('ble-id', false);
  });

  test('actively reacquires an already connected device without initializing it', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as never);
    const device = Device.fromDescriptor({
      id: 'usb-device',
      path: 'usb-device',
      session: 'old-session',
      protocolType: 'V1',
    } as never);
    device.mainId = 'old-session';
    device.commands = { disposed: false } as never;
    const release = jest.spyOn(device, 'release').mockImplementation(() => {
      device.mainId = null;
      device.originalDescriptor.session = null;
      device.commands.disposed = true;
      return Promise.resolve();
    });
    const acquire = jest.spyOn(device, 'acquire').mockImplementation(() => {
      device.mainId = 'new-session';
      device.originalDescriptor.session = 'new-session';
      device.originalDescriptor.protocolType = 'V2';
      device.commands.disposed = false;
      return Promise.resolve();
    });
    const initialize = jest.spyOn(device, 'initialize').mockResolvedValue(undefined);

    await device.run(() => Promise.resolve(undefined), {
      forceProtocolDetection: true,
      skipInitialize: true,
    });

    expect(release).toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledWith(undefined, {
      forceProtocolDetection: true,
    });
    expect(initialize).not.toHaveBeenCalled();
    expect(device.getProtocol()).toBe('V2');
  });

  test.each(['react-native', 'desktop-web-ble'] as const)(
    'keeps the freshly probed %s BLE session until the call completes',
    async env => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = Device.fromDescriptor({
        id: 'ble-device',
        path: 'ble-device',
        commType: 'ble',
        protocolType: 'V1',
      } as never);
      device.mainId = 'ble-device';
      device.commands = { disposed: false } as never;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      const release = jest.spyOn(device, 'release').mockResolvedValue(undefined);
      const run = jest.fn().mockResolvedValue(undefined);

      await device.run(run, {
        forceProtocolDetection: true,
        skipInitialize: true,
      });

      expect(run).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    }
  );

  test('keeps an explicit connectProtocol as a strict expected protocol', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = Device.fromDescriptor({
      id: 'ble-id',
      path: 'ble-id',
      commType: 'ble',
      protocolType: 'V1',
    } as never);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'ble-id', protocolType: 'V2' });
    device.deviceConnector = { acquire } as never;

    await device.acquire('V2');

    expect(acquire).toHaveBeenCalledWith('ble-id', undefined, true, 'V2', undefined, undefined);
    expect(device.getProtocol()).toBe('V2');
  });

  test.each([
    ['V2', true],
    ['V1', false],
  ] as const)(
    'retries a missing detected protocol only for an explicit Protocol %s connection',
    (connectProtocol, expected) => {
      const method = { payload: { connectProtocol } } as never;
      const error = {
        errorCode: HardwareErrorCode.RuntimeError,
        message: 'Device protocol has not been detected for ble-id',
      };

      expect(isMissingDetectedProtocolV2Error(method, error)).toBe(expected);
    }
  );

  test.each([
    [HardwareErrorCode.TransportProtocolProbeFailed, true],
    [HardwareErrorCode.TransportProtocolMismatch, false],
    [HardwareErrorCode.RuntimeError, false],
    [HardwareErrorCode.BleDeviceBondError, false],
  ] as const)(
    'retries a Protocol V2 probe mismatch with error code %s: %s',
    (errorCode, expected) => {
      const method = { payload: { connectProtocol: 'V2' } } as never;
      const error = {
        errorCode,
        message: 'diagnostic wording is not used for classification',
        params: { expectedProtocol: 'V2' },
      };

      expect(isRetryableBleProtocolV2ProbeError(method, error)).toBe(expected);
    }
  );

  test.each([
    [HardwareErrorCode.BleConnectedError, true],
    [HardwareErrorCode.BleTimeoutError, true],
    [HardwareErrorCode.TransportProtocolProbeFailed, true],
    [HardwareErrorCode.TransportProtocolMismatch, false],
    [HardwareErrorCode.PollingTimeout, false],
    [HardwareErrorCode.BleDeviceBondError, false],
  ] as const)('retries a BLE connection error with error code %s: %s', (errorCode, expected) => {
    const method = { payload: { connectProtocol: 'V2' } } as never;
    const error = {
      errorCode,
      message: 'BLE setup wedged repeatedly',
    };

    expect(isRetryableBleConnectionError(method, error)).toBe(expected);
  });

  test('does not retry a failed strict V1 probe as a V2 probe or after user cancellation', () => {
    const error = ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed, undefined, {
      expectedProtocol: 'V1',
    });
    const method = { payload: { connectProtocol: 'V2' } } as never;
    expect(isRetryableBleProtocolV2ProbeError(method, error)).toBe(false);
    expect(isRetryableBleConnectionError(method, error)).toBe(false);
    expect(
      isRetryableBleConnectionError(
        { payload: {}, device: { wasInterruptedByUser: () => true } } as never,
        ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed)
      )
    ).toBe(false);
  });

  test('does not retry the desktop acquire deadline fallback', () => {
    const method = { payload: { connectProtocol: 'V2' } } as never;
    const error = {
      errorCode: HardwareErrorCode.BleTimeoutError,
      params: { acquireDeadlineExceeded: true },
    };

    expect(isRetryableBleConnectionError(method, error)).toBe(false);
  });

  test.each(['V1', 'V2'] as const)(
    'stops the outer BLE poll after a manager reset for Protocol %s',
    async connectProtocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
      const acquire = jest
        .spyOn(Device.prototype, 'acquire')
        .mockRejectedValue(
          ERRORS.TypedError(HardwareErrorCode.PollingTimeout, 'BLE setup wedged repeatedly')
        );
      core = initCore();
      const response = await core.handleMessage({
        id: `manager-reset-${connectProtocol}`,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: `manager-reset-device-${connectProtocol}`,
          connectProtocol,
          retryCount: 1,
          pollIntervalTime: 1,
        },
      } as CoreMessage);

      expect(response).toMatchObject({
        success: false,
        payload: { code: HardwareErrorCode.PollingTimeout },
      });
      expect(acquire).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    [HardwareErrorCode.DeviceCheckDeviceIdError, true],
    [HardwareErrorCode.DeviceNotFound, false],
  ] as const)('treats device identity error code %s as a mismatch: %s', (errorCode, expected) => {
    expect(isDeviceIdentityMismatchError({ errorCode })).toBe(expected);
  });

  test('converts an internal transport disconnect into a public KnownDevice snapshot', () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    core = initCore();
    initConnector();
    const messages: CoreMessage[] = [];
    core.on(CORE_EVENT, message => messages.push(message));
    const device = createInitializedDevice('V2');
    DevicePool.devicesCache['ble-connect-id'] = device;

    DevicePool.emitter.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, {
      id: 'ble-connect-id',
      connectId: 'ble-connect-id',
      name: 'OneKey Test BLE',
    });

    const disconnectMessage = messages.find(message => message.type === DEVICE.DISCONNECT);
    expect(disconnectMessage?.payload.device).toMatchObject({
      connectId: 'ble-connect-id',
      serialNo: 'SERIAL-001',
      state: { protocol: 'V2' },
    });
    expect(() => JSON.stringify(disconnectMessage?.payload.device)).not.toThrow();
  });

  test.each(['V1', 'V2'] as const)(
    'preserves the %s connection identity for a transport disconnect after wipe',
    protocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as never);
      core = initCore();
      initConnector();
      const messages: CoreMessage[] = [];
      core.on(CORE_EVENT, message => messages.push(message));
      const device = createInitializedDevice(protocol);
      device.originalDescriptor.commType = 'webusb';
      const connectId = device.getConnectId();
      DevicePool.devicesCache[connectId] = device;

      device.invalidateAfterWipe();
      expect(device.toMessageObject()).toBeNull();
      DevicePool.emitter.emit(DEVICE.CONNECT, device);
      expect(messages.some(message => message.type === DEVICE.CONNECT)).toBe(false);
      DevicePool.emitter.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, { connectId });

      const disconnects = messages.filter(message => message.type === DEVICE.DISCONNECT);
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0].payload.device).toMatchObject({
        connectId,
        serialNo: 'SERIAL-001',
        deviceId: 'wallet-device-id',
      });
      expect(() => JSON.stringify(disconnects[0].payload.device)).not.toThrow();

      device.features = {
        ...createInitializedDevice(protocol).features,
        deviceId: 'new-device-id',
        initialized: false,
        mode: 'notInitialized',
      } as never;
      DevicePool.emitter.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, { connectId });
      const nextDisconnects = messages.filter(message => message.type === DEVICE.DISCONNECT);
      expect(nextDisconnects[1].payload.device).toMatchObject({
        deviceId: 'new-device-id',
        mode: 'notInitialized',
      });
    }
  );

  test('treats an acquired BLE device as reusable until the transport disconnects', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('desktop-web-ble' as never);
    const device = createInitializedDevice('V2');
    const acquire = jest.spyOn(device, 'acquire').mockResolvedValue(undefined);
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    (device as any).commands = { disposed: false };

    expect(device.isUsedHere()).toBe(true);
    await expect(device.connect('V2')).resolves.toBe(true);
    expect(acquire).not.toHaveBeenCalled();

    device.markTransportDisconnected();
    expect(device.isUsedHere()).toBe(false);
  });

  test.each([
    ['V2', 'Cancel', 'webusb'],
    ['V2', 'Cancel', 'desktop-web-ble'],
    ['V2', 'Cancel', 'react-native'],
    ['V1', 'Initialize', 'webusb'],
    ['V1', 'Cancel', 'desktop-web-ble'],
  ] as const)(
    'sends Protocol %s %s without treating the acquired %s session as disconnected',
    async (protocol, messageType, env) => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice(protocol);
      const post = jest.fn().mockResolvedValue(undefined);
      const call = jest.fn().mockResolvedValue(undefined);
      const cancel = jest.fn().mockResolvedValue(undefined);
      device.originalDescriptor.session = device.mainId;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      (device as any).commands = { transport: { post, call }, cancel };
      device.setCancelableAction(() =>
        messageType === 'Cancel'
          ? cancelDeviceInPrompt(device, false)
          : cancelDeviceWithInitialize(device)
      );

      await device.interruptionFromUser();

      if (messageType === 'Cancel') {
        expect(post).toHaveBeenCalledWith(device.mainId, 'Cancel', {});
        expect(call).not.toHaveBeenCalled();
      } else {
        expect(call).toHaveBeenCalledWith(device.mainId, 'Initialize', {});
        expect(post).not.toHaveBeenCalled();
      }
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(device.hasDeviceAcquire()).toBe(true);
    }
  );

  test.each(['react-native', 'desktop-web-ble', 'webusb', 'desktop-webusb'] as const)(
    'sends Cancel once for device verification on an already unlocked Protocol V2 %s device',
    async env => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice('V2');
      device.originalDescriptor.session = device.mainId;
      jest.spyOn(device, 'hasDeviceAcquire').mockReturnValue(true);
      const post = jest.fn().mockResolvedValue(undefined);
      const cancel = jest.fn().mockResolvedValue(undefined);
      device.commands = {
        transport: { post },
        cancelDevice: () => cancelDeviceInPrompt(device, false),
        cancel,
      } as never;
      const method = new DeviceVerify({
        payload: { method: 'deviceVerify', dataHex: '00' },
      });
      method.init();
      const postMessage = jest.fn();
      const coordinator = new ProtocolV2UiInteractionCoordinator(device, postMessage);
      device.beginProtocolV2UiInteraction();
      coordinator.enterMethodInteraction(resolveProtocolV2UiInteraction(method));

      await device.interruptionFromUser();
      await device.interruptionFromUser();

      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(device.mainId, 'Cancel', {});
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['react-native', 'react-native-usb', 'webusb', 'desktop-webusb'] as const)(
    'sends a fallback Cancel for an acquired Protocol V2 %s call with an open UI',
    async env => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice('V2');
      const post = jest.fn().mockResolvedValue(undefined);
      const cancelDevice = jest.fn(() => cancelDeviceInPrompt(device, false));
      const cancel = jest.fn().mockResolvedValue(undefined);
      device.originalDescriptor.session = device.mainId;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      device.commands = {
        transport: { post },
        cancelDevice,
        cancel,
      } as never;
      device.createProtocolV2UiPhaseMetadata('button', 'start');

      await device.interruptionFromUser();

      expect(cancelDevice).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(device.mainId, 'Cancel', {});
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['react-native', 'react-native-usb', 'webusb', 'desktop-webusb'] as const)(
    'does not send Cancel for an acquired Protocol V2 %s connect without an open UI',
    async env => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice('V2');
      const post = jest.fn().mockResolvedValue(undefined);
      const cancelDevice = jest.fn(() => cancelDeviceInPrompt(device, false));
      const cancel = jest.fn().mockResolvedValue(undefined);
      const disconnect = jest.fn().mockResolvedValue(undefined);
      device.originalDescriptor.session = device.mainId;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      device.deviceConnector = { disconnect } as never;
      device.commands = {
        transport: { post },
        cancelDevice,
        cancel,
      } as never;

      await device.interruptionFromUser();

      expect(cancelDevice).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  test('disconnects a BLE link without sending Cancel when the session is not acquired', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const post = jest.fn().mockResolvedValue(undefined);
    const cancelDevice = jest.fn(() => cancelDeviceInPrompt(device, false));
    const cancel = jest.fn().mockResolvedValue(undefined);
    const disconnect = jest.fn().mockResolvedValue(undefined);
    device.deviceConnector = { disconnect } as never;
    device.commands = {
      transport: { post },
      cancelDevice,
      cancel,
    } as never;

    await device.interruptionFromUser();

    expect(cancelDevice).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledWith(device.mainId);
    expect(device.hasDeviceAcquire()).toBe(false);
    expect(device.wasInterruptedByUser()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each(['V1', 'V2'] as const)(
    'disconnects and resolves when Protocol %s cancellation cleanup fails',
    async protocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const device = createInitializedDevice(protocol);
      const cleanupError = new Error('cancel cleanup failed');
      const cancel = jest.fn().mockRejectedValue(cleanupError);
      const disconnect = jest.fn().mockResolvedValue(undefined);
      device.deviceConnector = { disconnect } as never;
      device.commands = { cancel } as never;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;

      await expect(device.interruptionFromUser()).resolves.toBeUndefined();

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledWith(device.mainId);
      expect(device.hasDeviceAcquire()).toBe(false);
    }
  );

  test('does not finish acquire after the user already cancelled', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const disconnect = jest.fn().mockResolvedValue(undefined);
    let resolveAcquire: ((value: { uuid: string; protocolType: 'V2' }) => void) | undefined;
    const acquire = jest.fn(
      () =>
        new Promise<{ uuid: string; protocolType: 'V2' }>(resolve => {
          resolveAcquire = resolve;
        })
    );
    device.deviceConnector = { acquire, disconnect } as never;

    const acquirePromise = device.acquire('V2');
    await device.interruptionFromUser();
    resolveAcquire?.({ uuid: 'late-session', protocolType: 'V2' });

    await expect(acquirePromise).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(disconnect).toHaveBeenCalledWith('late-session');
    expect(device.hasDeviceAcquire()).toBe(false);
  });

  test('does not retry a BLE connection error after the user cancelled', () => {
    const device = createInitializedDevice('V2');
    device.beginConnectionAttempt();
    (device as unknown as { interruptedAttempt: number }).interruptedAttempt = (
      device as unknown as { connectionAttempt: number }
    ).connectionAttempt;
    const method = { payload: { connectProtocol: 'V2' }, device } as never;
    const error = {
      errorCode: HardwareErrorCode.BleConnectedError,
      message: 'BLE setup wedged repeatedly',
    };

    expect(isRetryableBleConnectionError(method, error)).toBe(false);
  });

  test('keeps a user cancel across a later BLE poll iteration', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const disconnect = jest.fn().mockResolvedValue(undefined);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'poll-session', protocolType: 'V2' });
    device.deviceConnector = { acquire, disconnect } as never;

    // First ensureConnected poll iteration.
    device.beginConnectionAttempt();
    await device.interruptionFromUser();
    expect(device.wasInterruptedByUser()).toBe(true);

    // A later poll must not call beginConnectionAttempt() again.
    await expect(device.acquire('V2')).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(device.wasInterruptedByUser()).toBe(true);
    expect(acquire).not.toHaveBeenCalled();
  });

  test('allows a new BLE connect after the previous attempt was cancelled', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const disconnect = jest.fn().mockResolvedValue(undefined);
    const acquire = jest.fn().mockResolvedValue({ uuid: 'next-session', protocolType: 'V2' });
    device.deviceConnector = { acquire, disconnect } as never;

    device.beginConnectionAttempt();
    await device.interruptionFromUser();
    expect(device.wasInterruptedByUser()).toBe(true);

    device.beginConnectionAttempt();
    await expect(device.acquire('V2')).resolves.toBeUndefined();

    expect(device.wasInterruptedByUser()).toBe(false);
    expect(device.hasDeviceAcquire()).toBe(true);
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  test('discards a late cancelled acquire after a newer connect attempt starts', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const disconnect = jest.fn().mockResolvedValue(undefined);
    let resolveAcquire: ((value: { uuid: string; protocolType: 'V2' }) => void) | undefined;
    const acquire = jest.fn(
      () =>
        new Promise<{ uuid: string; protocolType: 'V2' }>(resolve => {
          resolveAcquire = resolve;
        })
    );
    device.deviceConnector = { acquire, disconnect } as never;

    device.beginConnectionAttempt();
    const cancelledAcquire = device.acquire('V2');
    await device.interruptionFromUser();
    device.beginConnectionAttempt();
    resolveAcquire?.({ uuid: 'stale-session', protocolType: 'V2' });

    await expect(cancelledAcquire).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
    expect(disconnect).toHaveBeenCalledWith('stale-session');
    expect(device.hasDeviceAcquire()).toBe(false);
    expect(device.wasInterruptedByUser()).toBe(false);
  });

  test.each(['V1', 'V2'] as const)(
    'retires a failed USB %s session before the next user attempt',
    async protocol => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('desktop-webusb' as never);
      const device = createInitializedDevice(protocol);
      device.originalDescriptor = { ...device.originalDescriptor, session: device.mainId };
      const disconnect = jest.fn().mockResolvedValue(undefined);
      const release = jest.fn().mockResolvedValue(undefined);
      device.deviceConnector = { disconnect, release } as never;
      device.commands = { disposed: false, dispose: jest.fn() } as never;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      const error = ERRORS.TypedError(HardwareErrorCode.WebUsbDeviceAccessError);
      await expect(device.run(() => Promise.reject(error))).rejects.toBe(error);
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(disconnect).toHaveBeenCalledWith(device.mainId);
      expect(release).toHaveBeenCalledTimes(1);
      expect(device.hasDeviceAcquire()).toBe(false);
    }
  );

  test('waits for the canceled run to finish releasing before cancellation completes', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V2');
    const operation = createDeferred<void>();
    const releaseGate = createDeferred<void>();
    const cancelError = ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    const release = jest.spyOn(device, 'release').mockImplementation(() => releaseGate.promise);
    device.commands = {
      disposed: false,
      cancel: jest.fn(() => {
        operation.reject(cancelError);
        return Promise.resolve();
      }),
    } as never;
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;

    const runResult = device.run(() => operation.promise).catch(error => error);
    const cancellation = device.interruptionFromUser();
    let cancellationCompleted = false;
    cancellation.then(() => {
      cancellationCompleted = true;
    });

    await new Promise(resolve => {
      setImmediate(resolve);
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(cancellationCompleted).toBe(false);

    releaseGate.resolve();
    await cancellation;
    await expect(runResult).resolves.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromUser,
    });
  });

  test('waits for an in-flight V1 Initialize cancel action before release tears down BLE', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V1');
    device.originalDescriptor.session = device.mainId;
    device.markPreInitialized();
    const buttonAck = createDeferred<void>();
    const initializeCall = createDeferred<{ type: string; message: Record<string, unknown> }>();
    const events: string[] = [];

    const transportCall = jest.fn(() => {
      events.push('transport:initialize:start');
      // Mirror ReactNativeBleTransport settling the superseded ButtonAck with 714
      // while the replacement Initialize call is still waiting on the device.
      buttonAck.reject(ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise));
      return initializeCall.promise.then(res => {
        events.push('transport:initialize:done');
        return res;
      });
    });
    const connectorRelease = jest.fn(() => {
      events.push('connector:release');
      return Promise.resolve(true);
    });
    const connectorDisconnect = jest.fn().mockResolvedValue(undefined);
    const dispose = jest.fn(() => {
      events.push('commands:dispose');
      return Promise.resolve();
    });
    const commandsCancel = jest.fn(() => {
      events.push('commands:cancel');
      return Promise.resolve();
    });

    device.deviceConnector = {
      release: connectorRelease,
      disconnect: connectorDisconnect,
    } as never;
    device.commands = {
      disposed: false,
      transport: { call: transportCall },
      dispose,
      cancel: commandsCancel,
    } as never;
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    device.setCancelableAction(() => cancelDeviceWithInitialize(device));

    // Mirror Core inner(): catching BleForceCleanRunPromise (not in
    // ERROR_CODES_REQUIRE_RELEASE) lets Device._runInner fall through to release().
    const runPromise = device.run(async () => {
      try {
        await buttonAck.promise;
      } catch {
        // Core resolves the request with 714 and returns normally, triggering release().
      }
    });

    const cancellation = device.interruptionFromUser();
    await new Promise(resolve => {
      setImmediate(resolve);
    });

    expect(transportCall).toHaveBeenCalledWith(device.mainId, 'Initialize', {});
    expect(dispose).not.toHaveBeenCalled();
    expect(connectorRelease).not.toHaveBeenCalled();
    expect(device.isPreInitializedValid(20000)).toBe(false);

    initializeCall.resolve({ type: 'Features', message: {} });
    await cancellation;
    await runPromise.catch(() => undefined);

    expect(events.indexOf('transport:initialize:done')).toBeGreaterThan(-1);
    expect(events.indexOf('commands:dispose')).toBeGreaterThan(
      events.indexOf('transport:initialize:done')
    );
    expect(events.indexOf('connector:release')).toBeGreaterThan(
      events.indexOf('transport:initialize:done')
    );
  });

  test('bounds waiting for a stalled user cancel wire action so release still completes', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'performance'] });
    try {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
      const device = createInitializedDevice('V1');
      device.originalDescriptor.session = device.mainId;
      const buttonAck = createDeferred<void>();
      const stalledInitialize = createDeferred<void>();
      const connectorRelease = jest.fn().mockResolvedValue(true);
      const dispose = jest.fn().mockResolvedValue(undefined);
      const commandsCancel = jest.fn().mockResolvedValue(undefined);

      device.deviceConnector = {
        release: connectorRelease,
        disconnect: jest.fn().mockResolvedValue(undefined),
      } as never;
      device.commands = {
        disposed: false,
        dispose,
        cancel: commandsCancel,
      } as never;
      (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
      device.setCancelableAction(() => {
        buttonAck.reject(ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise));
        return stalledInitialize.promise;
      });

      const runPromise = device.run(async () => {
        try {
          await buttonAck.promise;
        } catch {
          // falls through to release()
        }
      });

      const cancellation = device.interruptionFromUser();
      await new Promise(resolve => {
        setImmediate(resolve);
      });

      expect(connectorRelease).not.toHaveBeenCalled();

      // Still waiting at 10s so a slow BLE write within its 10s watchdog is not cut off.
      jest.advanceTimersByTime(10000);
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(connectorRelease).not.toHaveBeenCalled();

      // Backstop fires at 15s (10s write watchdog + 5s response wait).
      jest.advanceTimersByTime(5000);
      await cancellation;
      await runPromise.catch(() => undefined);

      expect(commandsCancel).toHaveBeenCalledTimes(1);
      expect(connectorRelease).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('registers per-device cleanup barriers for global BLE cancel without connectId', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    core = initCore();
    const context = (core as any).getCoreContext();
    const cancelGate = createDeferred<void>();
    const device = createInitializedDevice('V1');
    const interruption = jest.fn(() => cancelGate.promise);
    device.interruptionFromUser = interruption as never;

    const task = context.requestQueue.createTask({
      responseID: 204,
      connectId: 'global-cancel-classic1s',
      device,
    } as never);
    const signal = task.abortController?.signal;

    cancel(context);

    expect(signal?.aborted).toBe(true);
    expect(context.requestQueue.getTask(task.id)).toBeUndefined();
    expect(interruption).toHaveBeenCalledTimes(1);
    const barrier = context.getPrePendingCallPromise('global-cancel-classic1s');
    expect(barrier).toBe(cancelGate.promise);

    let barrierResolved = false;
    barrier.then(() => {
      barrierResolved = true;
    });
    await new Promise(resolve => {
      setImmediate(resolve);
    });
    expect(barrierResolved).toBe(false);

    cancelGate.resolve();
    await barrier;
    expect(barrierResolved).toBe(true);
  });

  test('stale parked release and cancel do not tear down a newer BLE attempt reusing commands', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const device = createInitializedDevice('V1');
    device.originalDescriptor.session = device.mainId;
    const buttonAck = createDeferred<void>();
    const oldInitCancel = createDeferred<void>();
    const connectorRelease = jest.fn().mockResolvedValue(true);
    const connectorDisconnect = jest.fn().mockResolvedValue(undefined);
    const dispose = jest.fn().mockResolvedValue(undefined);
    const commandsCancel = jest.fn().mockResolvedValue(undefined);

    device.deviceConnector = {
      release: connectorRelease,
      disconnect: connectorDisconnect,
    } as never;
    device.commands = {
      disposed: false,
      dispose,
      cancel: commandsCancel,
    } as never;
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    device.setCancelableAction(() => {
      buttonAck.reject(ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise));
      return oldInitCancel.promise;
    });

    const oldRun = device.run(async () => {
      try {
        await buttonAck.promise;
      } catch {
        // falls through to release()
      }
    });

    const oldCancellation = device.interruptionFromUser();
    await new Promise(resolve => {
      setImmediate(resolve);
    });
    expect(connectorRelease).not.toHaveBeenCalled();

    // A newer attempt takes over while the old release/cancel is still parked,
    // reusing the same DeviceCommands instance (as BLE can when keeping the link).
    device.beginConnectionAttempt();
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;

    oldInitCancel.resolve();
    await oldCancellation;
    await oldRun.catch(() => undefined);

    expect(dispose).not.toHaveBeenCalled();
    expect(commandsCancel).not.toHaveBeenCalled();
    expect(connectorRelease).not.toHaveBeenCalled();
    expect(connectorDisconnect).not.toHaveBeenCalled();
    expect(device.hasDeviceAcquire()).toBe(true);
  });

  test.each([
    [EDeviceType.Pro2, 'webusb', false, DeviceType.PRO2],
    [EDeviceType.Neo, 'webusb', false, DeviceType.NEO],
    [EDeviceType.Pro2, 'desktop-web-ble', true, DeviceType.PRO2],
    [EDeviceType.Neo, 'desktop-web-ble', true, DeviceType.NEO],
    [EDeviceType.Pro2, 'react-native', true, DeviceType.PRO2],
    [EDeviceType.Neo, 'react-native', true, DeviceType.NEO],
    [EDeviceType.Pro2, 'lowlevel', false, DeviceType.PRO2],
  ] as const)(
    'refreshes %s runtime state after acquiring a fresh %s session',
    async (deviceType, env, isBle, protocolV2DeviceType) => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      const device = createInitializedDevice('V2');
      const staleProtocolInfo = {
        version: 1,
        build_fingerprint: 'bootloader__1.0.0__abcdef0__PROD__RELEASE',
        supported_messages: [],
      };
      const freshProtocolInfo = {
        version: 1,
        build_fingerprint: 'application__5.0.0__abcdef0__PROD__RELEASE',
        supported_messages: [PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE],
      };
      device.updateState(
        {
          identity: { deviceType },
          status: { mode: 'bootloader' },
          raw: { protocolV2ProtocolInfo: staleProtocolInfo },
        },
        'initialize'
      );
      const acquire = jest
        .fn()
        .mockResolvedValue(isBle ? { uuid: 'fresh-session', protocolType: 'V2' } : 'fresh-session');
      device.deviceConnector = { acquire } as never;

      await device.acquire('V2', { throwOnRunPromiseError: true });
      const typedCall = jest.fn().mockImplementation((requestType: string) => {
        if (requestType === 'DeviceInfoGet') {
          return {
            message: {
              protocol_version: 2,
              hw: { Device_type: protocolV2DeviceType, serial_no: 'SERIAL-001' },
              main_mcu: { application: { version: '5.0.0' } },
            },
          };
        }
        if (requestType === 'ProtocolInfoRequest') {
          return { message: freshProtocolInfo };
        }
        if (requestType === 'DeviceStatusGet') {
          return {
            message: { init_states: true, unlocked: true, device_id: 'wallet-device-id' },
          };
        }
        throw new Error(`Unexpected request: ${requestType}`);
      });
      device.commands.typedCall = typedCall as never;

      await device.initialize();

      expect(typedCall.mock.calls.map(callArgs => callArgs[0])).toEqual([
        'DeviceInfoGet',
        'ProtocolInfoRequest',
        'DeviceStatusGet',
      ]);
      expect(device.state?.status.mode).toBe('normal');
      expect(device.state?.identity.deviceType).toBe(deviceType);
      expect(device.hasDeviceAcquire()).toBe(true);
    }
  );

  test('exposes the current transport usage state in public device snapshots', () => {
    const getSettings = jest
      .spyOn(DataManager, 'getSettings')
      .mockReturnValue('desktop-web-ble' as never);
    const device = createInitializedDevice('V2');

    expect(device.toMessageObject()?.status).toBe('available');
    expect(device.toMessageObject()?.connectProtocol).toBe('V2');

    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    expect(device.toMessageObject()?.status).toBe('used');

    device.markTransportDisconnected();
    expect(device.toMessageObject()?.status).toBe('available');

    getSettings.mockReturnValue('web' as never);
    device.originalDescriptor.session = 'external-session';
    expect(device.toMessageObject()?.status).toBe('occupied');
  });

  test.each([
    ['react-native', 'V1'],
    ['react-native', 'V2'],
    ['lowlevel', 'V1'],
    ['lowlevel', 'V2'],
  ] as const)(
    'emits KnownDevice snapshots for %s Protocol %s connect and disconnect events',
    async (env, protocol) => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      core = initCore();
      initConnector();

      await core.handleMessage({
        id: 'register-device-connect-listener',
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: { method: 'clearSessionCache' },
      } as CoreMessage);

      const messages: CoreMessage[] = [];
      core.on(CORE_EVENT, message => messages.push(message));
      const internalDevice = createInitializedDevice(protocol);

      DevicePool.emitter.emit(DEVICE.CONNECT, internalDevice);
      internalDevice.updateState({ identity: { label: 'Updated label' } }, 'settings-write');
      DevicePool.emitter.emit(DEVICE.DISCONNECT, internalDevice);

      const connectMessage = messages.find(message => message.type === DEVICE.CONNECT);
      const disconnectMessage = messages.find(message => message.type === DEVICE.DISCONNECT);
      const connectedDevice = connectMessage?.payload.device as KnownDevice;
      const disconnectedDevice = disconnectMessage?.payload.device as KnownDevice;

      expect(connectedDevice).toMatchObject({
        connectId: 'ble-connect-id',
        serialNo: 'SERIAL-001',
        uuid: 'SERIAL-001',
        status: 'available',
        label: 'OneKey Test',
        state: { protocol },
      });
      expect(disconnectedDevice).toMatchObject({
        connectId: 'ble-connect-id',
        serialNo: 'SERIAL-001',
        uuid: 'SERIAL-001',
        status: 'available',
        label: 'Updated label',
        state: { protocol },
      });
      expect(connectedDevice).not.toBe(internalDevice);
      expect(connectedDevice).not.toBe(disconnectedDevice);
      expect(connectedDevice).not.toHaveProperty('run');
      expect(connectedDevice).not.toHaveProperty('acquire');
      expect(connectedDevice).not.toHaveProperty('commands');
      expect(() => JSON.stringify(connectedDevice)).not.toThrow();
      expect(connectedDevice.label).toBe('OneKey Test');
    }
  );

  test('react-native-combined with unknown activeCommType enumerates first so a saved USB serial connectId resolves to USB, and falls back to BLE when no USB device matches', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-combined' as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);

    const acquireCalls: Array<Record<string, unknown>> = [];
    const transportMock = {
      enumerate: jest.fn(),
      acquire: jest.fn((input: Record<string, unknown>) => {
        acquireCalls.push(input);
        if (input.path === 'SN_SAVED_USB') {
          return Promise.resolve('SN_SAVED_USB');
        }
        return Promise.resolve({ uuid: input.uuid, protocolType: 'V2' });
      }),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn(),
      post: jest.fn(),
      read: jest.fn(),
      cancel: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => 'V2'),
      configured: true,
    };
    TransportManager.transport = transportMock as never;

    // 1. Saved USB serial connectId before any enumerate() -> enumerates USB, acquires via path
    DataManager.setActiveCommType(undefined);
    transportMock.enumerate.mockImplementationOnce(() => {
      DataManager.setActiveCommType('usb');
      return Promise.resolve([
        { id: 'SN_SAVED_USB', path: 'SN_SAVED_USB', name: 'OneKey Pro 2', commType: 'usb' },
      ]);
    });
    const initSpy = jest
      .spyOn(Device.prototype, 'initialize')
      .mockImplementation(function (this: Device) {
        this.features = {
          protocol: 'V2',
          deviceType: EDeviceType.Pro2,
          firmwareType: 'universal',
          serialNo: 'SN_SAVED_USB',
          mode: 'normal',
          initialized: true,
        } as never;
        return Promise.resolve();
      });
    const getStateRunSpy = jest
      .spyOn(GetDeviceState.prototype, 'run')
      .mockResolvedValue({ mode: 'normal' } as never);

    core = initCore();
    initConnector();

    await expect(
      core.handleMessage({
        id: 701,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'SN_SAVED_USB',
          retryCount: 0,
        },
      } as CoreMessage)
    ).resolves.toMatchObject({ success: true });

    expect(transportMock.enumerate).toHaveBeenCalledTimes(1);
    expect(acquireCalls[0]).toEqual(expect.objectContaining({ path: 'SN_SAVED_USB' }));
    expect(acquireCalls[0]).not.toHaveProperty('uuid');

    // 2. Saved BLE connectId with unknown activeCommType -> enumerate finds no USB, flips to 'ble',
    // skips DevicePool probing of BLE scan list, and falls through to BLE acquire({ uuid }).
    await core.dispose();
    DevicePool.resetState();
    acquireCalls.length = 0;
    transportMock.enumerate.mockClear();
    DataManager.setActiveCommType(undefined);

    transportMock.enumerate.mockImplementationOnce(() => {
      DataManager.setActiveCommType('ble');
      return Promise.resolve([
        { id: 'AA:BB:CC:DD:EE:FF', name: 'OneKey Pro 2', commType: 'ble' },
        { id: '11:22:33:44:55:66', name: 'Other BLE', commType: 'ble' },
      ]);
    });
    const getDevicesSpy = jest.spyOn(DevicePool, 'getDevices');

    core = initCore();
    initConnector();
    await expect(
      core.handleMessage({
        id: 702,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'AA:BB:CC:DD:EE:FF',
          retryCount: 0,
        },
      } as CoreMessage)
    ).resolves.toMatchObject({ success: true });

    expect(transportMock.enumerate).toHaveBeenCalledTimes(1);
    expect(getDevicesSpy).not.toHaveBeenCalled();
    expect(acquireCalls[0]).toEqual(expect.objectContaining({ uuid: 'AA:BB:CC:DD:EE:FF' }));
    expect(acquireCalls[0]).not.toHaveProperty('path');

    initSpy.mockRestore();
    getStateRunSpy.mockRestore();
  });

  test('react-native-combined cancel() without connectId interrupts devices regardless of activeCommType', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-combined' as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
    DataManager.setActiveCommType(undefined);

    const blePending = createDeferred<unknown>();
    const transportMock = {
      enumerate: jest.fn().mockResolvedValue([]),
      acquire: jest.fn(() => blePending.promise),
      release: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => undefined),
      configured: true,
    };
    TransportManager.transport = transportMock as never;

    const cachedBleDevice = Device.fromDescriptor({
      id: 'AA:BB:CC:DD:EE:FF',
      commType: 'ble',
    } as never);
    const interruptSpy = jest
      .spyOn(cachedBleDevice, 'interruptionFromUser')
      .mockResolvedValue(undefined);
    jest.spyOn(Device, 'fromDescriptor').mockReturnValue(cachedBleDevice);

    core = initCore();
    initConnector();

    // Flip activeCommType to 'ble' so connectDeviceForBle enters acquire(), then reset to undefined
    // before calling cancel() without connectId to simulate a mixed/unknown global state.
    DataManager.setActiveCommType('ble');
    const pendingCall = core.handleMessage({
      id: 703,
      event: IFRAME.CALL,
      type: IFRAME.CALL,
      payload: {
        method: 'getDeviceState',
        connectId: 'AA:BB:CC:DD:EE:FF',
      },
    } as CoreMessage);

    await new Promise(resolve => {
      setImmediate(resolve);
    });
    DataManager.setActiveCommType(undefined);

    await core.handleMessage({
      type: IFRAME.CANCEL,
      payload: {},
    } as CoreMessage);

    blePending.reject(ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled));
    await expect(pendingCall).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.DeviceInterruptedFromUser },
    });
    expect(interruptSpy).toHaveBeenCalledTimes(1);
  });

  test('keeps PRE_PENDING_CALL_TIMEOUT_MS strictly above USER_CANCEL_ACTION_TIMEOUT_MS', () => {
    expect(PRE_PENDING_CALL_TIMEOUT_MS).toBeGreaterThan(USER_CANCEL_ACTION_TIMEOUT_MS);
  });

  test('suspends default 10s ensureConnected timeout while USB permission prompt is pending', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);
      jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);

      const permissionGate = createDeferred<void>();
      let permissionPending = false;
      const transportMock = {
        enumerate: jest.fn(async () => {
          permissionPending = true;
          await permissionGate.promise;
          permissionPending = false;
          return [
            { id: 'SN_PERM_USB', path: 'SN_PERM_USB', name: 'OneKey Pro 2', commType: 'usb' },
          ];
        }),
        getPermissionWaitPromise: jest.fn(() =>
          permissionPending ? permissionGate.promise : undefined
        ),
        acquire: jest.fn().mockResolvedValue('SN_PERM_USB'),
        release: jest.fn().mockResolvedValue(undefined),
        call: jest.fn(),
        post: jest.fn(),
        read: jest.fn(),
        cancel: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        getProtocolType: jest.fn(() => 'V2'),
        configured: true,
      };
      TransportManager.transport = transportMock as never;

      const initSpy = jest
        .spyOn(Device.prototype, 'initialize')
        .mockImplementation(function (this: Device) {
          this.features = {
            protocol: 'V2',
            deviceType: EDeviceType.Pro2,
            firmwareType: 'universal',
            serialNo: 'SN_PERM_USB',
            mode: 'normal',
            initialized: true,
          } as never;
          return Promise.resolve();
        });
      const getStateRunSpy = jest
        .spyOn(GetDeviceState.prototype, 'run')
        .mockResolvedValue({ mode: 'normal' } as never);

      core = initCore();
      initConnector();

      // Default public-call settings (no timeout override -> 10s default)
      const callPromise = core.handleMessage({
        id: 704,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'SN_PERM_USB',
          retryCount: 0,
        },
      } as CoreMessage);

      // Advance past the 10s default connection deadline while permission dialog is still open
      await jest.advanceTimersByTimeAsync(12000);
      expect(transportMock.getPermissionWaitPromise).toHaveBeenCalled();

      // User grants permission at 12s -> call completes successfully
      permissionGate.resolve();
      await jest.advanceTimersByTimeAsync(0);

      await expect(callPromise).resolves.toMatchObject({ success: true });
      initSpy.mockRestore();
      getStateRunSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  test.each(['react-native-usb', 'react-native-combined'] as const)(
    'searchDevices does not re-acquire an active %s endpoint while a signing/device call is in flight',
    async env => {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue(env as never);
      jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'ensureInitialized').mockResolvedValue(undefined);
      DataManager.setActiveCommType('usb');

      const descriptor = {
        id: 'SN_ACTIVE_USB',
        path: 'SN_ACTIVE_USB',
        name: 'OneKey Pro 2',
        commType: 'usb' as const,
      };
      const transportMock = {
        enumerate: jest.fn().mockResolvedValue([descriptor]),
        acquire: jest.fn().mockResolvedValue('SN_ACTIVE_USB'),
        release: jest.fn().mockResolvedValue(undefined),
        call: jest.fn(),
        post: jest.fn(),
        read: jest.fn(),
        cancel: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        getProtocolType: jest.fn(() => 'V2'),
        configured: true,
      };
      TransportManager.transport = transportMock as never;

      const initSpy = jest
        .spyOn(Device.prototype, 'initialize')
        .mockImplementation(function (this: Device) {
          this.features = {
            protocol: 'V2',
            deviceType: EDeviceType.Pro2,
            firmwareType: 'universal',
            serialNo: 'SN_ACTIVE_USB',
            mode: 'normal',
            initialized: true,
          } as never;
          return Promise.resolve();
        });
      const runStarted = createDeferred<void>();
      const runGate = createDeferred<{ mode: string }>();
      const getStateRunSpy = jest.spyOn(GetDeviceState.prototype, 'run').mockImplementation(() => {
        runStarted.resolve();
        return runGate.promise as never;
      });

      core = initCore();
      initConnector();

      const activeCall = core.handleMessage({
        id: 705,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'SN_ACTIVE_USB',
          retryCount: 0,
        },
      } as CoreMessage);

      await runStarted.promise;
      const acquireCountBeforeSearch = transportMock.acquire.mock.calls.length;

      // Trigger searchDevices while the active USB call is waiting on confirmation
      const searchResult = await core.handleMessage({
        id: 706,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'searchDevices',
        },
      } as CoreMessage);

      expect(searchResult).toMatchObject({
        success: true,
        payload: [expect.objectContaining({ connectId: 'SN_ACTIVE_USB' })],
      });
      // Must NOT re-acquire or disrupt the active USB endpoint
      expect(transportMock.acquire).toHaveBeenCalledTimes(acquireCountBeforeSearch);

      runGate.resolve({ mode: 'normal' });
      await expect(activeCall).resolves.toMatchObject({ success: true });

      initSpy.mockRestore();
      getStateRunSpy.mockRestore();
    }
  );

  test('credits USB permission wait time when permission clears just before the 10s deadline so probing completes', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);
      jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
      jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);

      const permissionGate = createDeferred<void>();
      const probeGate = createDeferred<void>();
      let permissionPending = false;
      let permissionWaitTotalMs = 0;
      const transportMock = {
        enumerate: jest.fn(async () => {
          permissionPending = true;
          await permissionGate.promise;
          permissionPending = false;
          permissionWaitTotalMs += 9500;
          return [
            {
              id: 'SN_PERM_BUDGET',
              path: 'SN_PERM_BUDGET',
              name: 'OneKey Pro 2',
              commType: 'usb',
            },
          ];
        }),
        getPermissionWaitPromise: jest.fn(() =>
          permissionPending ? permissionGate.promise : undefined
        ),
        getPermissionWaitTimeMs: jest.fn(() => permissionWaitTotalMs),
        acquire: jest.fn().mockResolvedValue('SN_PERM_BUDGET'),
        release: jest.fn().mockResolvedValue(undefined),
        call: jest.fn(),
        post: jest.fn(),
        read: jest.fn(),
        cancel: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        getProtocolType: jest.fn(() => 'V2'),
        configured: true,
      };
      TransportManager.transport = transportMock as never;

      const initSpy = jest
        .spyOn(Device.prototype, 'initialize')
        .mockImplementation(async function (this: Device) {
          await probeGate.promise;
          this.features = {
            protocol: 'V2',
            deviceType: EDeviceType.Pro2,
            firmwareType: 'universal',
            serialNo: 'SN_PERM_BUDGET',
            mode: 'normal',
            initialized: true,
          } as never;
        });
      const getStateRunSpy = jest
        .spyOn(GetDeviceState.prototype, 'run')
        .mockResolvedValue({ mode: 'normal' } as never);

      core = initCore();
      initConnector();

      const callPromise = core.handleMessage({
        id: 707,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'SN_PERM_BUDGET',
          retryCount: 0,
        },
      } as CoreMessage);

      // Permission clears at 9.5s (just before the 10s deadline), then probing takes 2s (to 11.5s).
      await jest.advanceTimersByTimeAsync(9500);
      permissionGate.resolve();
      await jest.advanceTimersByTimeAsync(2000);
      probeGate.resolve();
      await jest.advanceTimersByTimeAsync(0);

      await expect(callPromise).resolves.toMatchObject({ success: true });
      initSpy.mockRestore();
      getStateRunSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  test('searchDevices returns descriptor-only without stale features when a swapped USB device shares a placeholder path', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'ensureInitialized').mockResolvedValue(undefined);

    const placeholderPath = '000000000000';
    let currentHandle = '/dev/bus/usb/001/002';
    const transportMock = {
      enumerate: jest.fn(() =>
        Promise.resolve([
          {
            id: placeholderPath,
            path: placeholderPath,
            name: 'OneKey',
            commType: 'usb' as const,
            device: currentHandle,
          },
        ])
      ),
      acquire: jest.fn().mockResolvedValue(placeholderPath),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn(),
      post: jest.fn(),
      read: jest.fn(),
      cancel: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => 'V1'),
      configured: true,
    };
    TransportManager.transport = transportMock as never;

    const initSpy = jest
      .spyOn(Device.prototype, 'initialize')
      .mockImplementation(function (this: Device) {
        this.features = {
          protocol: 'V1',
          deviceType: EDeviceType.Pro,
          serialNo: 'OLD_DEVICE_SERIAL',
          onekey_serial_no: 'OLD_DEVICE_SERIAL',
          bootloader_mode: true,
          initialized: true,
        } as never;
        return Promise.resolve();
      });
    const runStarted = createDeferred<void>();
    const runGate = createDeferred<{ mode: string }>();
    const getStateRunSpy = jest.spyOn(GetDeviceState.prototype, 'run').mockImplementation(() => {
      runStarted.resolve();
      return runGate.promise as never;
    });

    core = initCore();
    initConnector();

    const activeCall = core.handleMessage({
      id: 708,
      event: IFRAME.CALL,
      type: IFRAME.CALL,
      payload: {
        method: 'getDeviceState',
        connectId: placeholderPath,
        retryCount: 0,
      },
    } as CoreMessage);

    await runStarted.promise;
    const acquireCountBeforeSearch = transportMock.acquire.mock.calls.length;

    // Swap in a different USB device that shares the all-zero placeholder path on a new native handle.
    currentHandle = '/dev/bus/usb/001/003';
    const searchResult = await core.handleMessage({
      id: 709,
      event: IFRAME.CALL,
      type: IFRAME.CALL,
      payload: {
        method: 'searchDevices',
      },
    } as CoreMessage);

    // Must neither probe the active path nor leak the previous device's serialNo/features.
    expect(transportMock.acquire).toHaveBeenCalledTimes(acquireCountBeforeSearch);
    expect(searchResult).toMatchObject({
      success: true,
      payload: [
        expect.objectContaining({
          connectId: placeholderPath,
          serialNo: null,
          deviceId: null,
        }),
      ],
    });

    runGate.resolve({ mode: 'bootloader' });
    await expect(activeCall).resolves.toMatchObject({ success: true });

    initSpy.mockRestore();
    getStateRunSpy.mockRestore();
  });

  test('react-native-combined reconnects a saved V1 firmware serial even after BLE fallback when USB path differs from serial', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-combined' as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
    DataManager.setActiveCommType('ble');

    const transportMock = {
      enumerate: jest.fn(() => {
        DataManager.setActiveCommType('usb');
        return Promise.resolve([
          {
            id: 'usb-1209-53c1-OneKey',
            path: 'usb-1209-53c1-OneKey',
            name: 'OneKey',
            commType: 'usb' as const,
          },
        ]);
      }),
      acquire: jest.fn().mockResolvedValue('usb-1209-53c1-OneKey'),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn(),
      post: jest.fn(),
      read: jest.fn(),
      cancel: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => 'V1'),
      configured: true,
    };
    TransportManager.transport = transportMock as never;

    const initSpy = jest
      .spyOn(Device.prototype, 'initialize')
      .mockImplementation(function (this: Device) {
        this.features = {
          protocol: 'V1',
          deviceType: EDeviceType.Classic1s,
          onekey_serial_no: 'B24_V1_FW_SERIAL',
          serialNo: 'B24_V1_FW_SERIAL',
          initialized: true,
        } as never;
        return Promise.resolve();
      });
    const getStateRunSpy = jest
      .spyOn(GetDeviceState.prototype, 'run')
      .mockResolvedValue({ mode: 'normal' } as never);

    core = initCore();
    initConnector();

    await expect(
      core.handleMessage({
        id: 710,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'B24_V1_FW_SERIAL',
          retryCount: 0,
        },
      } as CoreMessage)
    ).resolves.toMatchObject({ success: true });

    expect(transportMock.enumerate).toHaveBeenCalledTimes(1);
    expect(transportMock.acquire).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'usb-1209-53c1-OneKey' })
    );

    initSpy.mockRestore();
    getStateRunSpy.mockRestore();
  });

  test('react-native-usb reports WebUsbDeviceAccessError instead of DeviceNotFound when user denies USB permission', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);

    const transportMock = {
      enumerate: jest.fn().mockResolvedValue([]),
      hasDeniedUsbPermission: jest.fn(() => true),
      acquire: jest.fn(),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn(),
      post: jest.fn(),
      read: jest.fn(),
      cancel: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => undefined),
      configured: true,
    };
    TransportManager.transport = transportMock as never;

    core = initCore();
    initConnector();

    await expect(
      core.handleMessage({
        id: 711,
        event: IFRAME.CALL,
        type: IFRAME.CALL,
        payload: {
          method: 'getDeviceState',
          connectId: 'SN_DENIED_USB',
          retryCount: 0,
        },
      } as CoreMessage)
    ).resolves.toMatchObject({
      success: false,
      payload: { code: HardwareErrorCode.WebUsbDeviceAccessError },
    });
  });
});
