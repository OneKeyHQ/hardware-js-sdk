import { TRANSPORT_EVENT } from '@onekeyfe/hd-transport';
import { createDeferred } from '@onekeyfe/hd-shared';

import { DevicePool } from '../src/device/DevicePool';
import { DeviceList } from '../src/device/DeviceList';
import { Device } from '../src/device/Device';
import RequestQueue from '../src/core/RequestQueue';
import { PollingStateManager } from '../src/core/PollingStateManager';
import SearchDevices from '../src/api/SearchDevices';
import { BaseMethod } from '../src/api/BaseMethod';
import { DataManager } from '../src/data-manager';
import TransportManager from '../src/data-manager/TransportManager';
import { cancel, initConnector, initCore } from '../src/core';
import { DEVICE, IFRAME } from '../src/events';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const IOS_U = 'BF0BB072-1234-5678-9ABC-DEF01234C554';
const IOS_L = 'bf0bb072-1234-5678-9abc-def01234c554';
const [MAC_U, MAC_L] = ['AA:BB:CC:DD:EE:FF', 'aa:bb:cc:dd:ee:ff'];
const [NOBLE_U, NOBLE_L] = ['AABBCCDDEEFF', 'aabbccddeeff'];
const NOBLE_MAC_U = 'BF0BB072123456789ABCDEF01234C554';
const NOBLE_MAC_L = 'bf0bb072123456789abcdef01234c554';
const [HEX_U, HEX_L] = ['ABCDEF0123456789', 'abcdef0123456789'];
const [B64_A, B64_B] = ['AbCdEf0123456789+/==', 'abcdef0123456789+/=='];
const [USB_U, USB_L] = ['usb-1209-4f4c-OneKey', 'usb-1209-4f4c-onekey'];

class DummyMethod extends BaseMethod {
  init() {
    this.useDevice = true;
  }

  run() {
    return Promise.resolve(null);
  }
}

const origFromDescriptor = Device.fromDescriptor.bind(Device);
const setEnv = (e: string) => jest.spyOn(DataManager, 'getSettings').mockReturnValue(e as never);
const mkM = (id: number, connectId: string, method = 'd') =>
  new DummyMethod({ id, payload: { method, connectId, passphraseState: 's1' } });
const fake = (path: string, commType: string) =>
  ({ originalDescriptor: { path, commType } } as any);
const desc = (id: string, commType = 'ble', extra = {}) =>
  ({ id, path: id, name: 'Neo', commType, debug: false, ...extra } as any);
const mockTx = (over = {}) => {
  jest.spyOn(TransportManager, 'load').mockImplementation(() => undefined as never);
  jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
  const tx = { stop: jest.fn(), getProtocolType: jest.fn(() => 'V2'), ...over };
  jest.spyOn(TransportManager, 'getTransport').mockReturnValue(tx as never);
  return tx;
};
const withCore = async (fn: (core: ReturnType<typeof initCore>) => Promise<void>) => {
  const core = initCore();
  initConnector();
  try {
    await fn(core);
  } finally {
    await core.dispose();
  }
};
const spyFromDesc = (onNew?: (d: Device, descriptor: any) => void) => {
  const created: Device[] = [];
  jest.spyOn(Device, 'fromDescriptor').mockImplementation((d, sdkId) => {
    const dev = origFromDescriptor(d, sdkId);
    onNew?.(dev, d);
    created.push(dev);
    return dev;
  });
  return created;
};
const callFeat = (core: any, id: number, connectId?: string, force = false) => {
  const payload: any = { method: 'getFeatures', onlyConnectBleDevice: true };
  if (connectId) payload.connectId = connectId;
  if (force) payload.forceProtocolDetection = true;
  return core.handleMessage({ id, type: IFRAME.CALL, payload } as any);
};
const runSearch = async (env: string, descriptors: any[]) => {
  setEnv(env);
  jest.spyOn(DataManager, 'isBleConnect').mockReturnValue(true);
  jest.spyOn(TransportManager, 'configure').mockResolvedValue(undefined);
  const m = new SearchDevices({ id: 1, payload: { method: 'searchDevices' } } as never);
  m.init();
  m.connector = { enumerate: jest.fn().mockResolvedValue({ descriptors }) } as never;
  return m.run();
};

describe('Core BLE connectId canonicalization & isolation', () => {
  afterEach(() => {
    DevicePool.dispose();
    jest.restoreAllMocks();
  });

  test('DevicePool/DeviceList reuse mixed-case BLE UUIDs and isolate WebBLE, USB, and commType mismatches', async () => {
    setEnv('react-native');
    const upper = desc(IOS_U, 'ble', { protocolType: 'V2' });
    const lower = { ...upper, id: IOS_L, path: IOS_L };
    const bleDev = {
      originalDescriptor: upper,
      updateDescriptor: jest.fn(),
      isProtocolV2: () => true,
      isUnacquired: () => false,
      needReloadDevice: false,
      getConnectId: () => IOS_U,
    } as any;
    DevicePool.devicesCache = { [IOS_U]: bleDev };
    expect((await DevicePool.getDevices([lower], IOS_L)).deviceList).toEqual([bleDev]);
    expect(bleDev.updateDescriptor).toHaveBeenCalledWith(upper, true);
    expect(DevicePool.getDeviceByPath(IOS_L)).toBe(bleDev);
    const list = new DeviceList();
    list.devices = { [IOS_U]: bleDev };
    expect(list.getDevice(IOS_L)).toBe(bleDev);

    const events: unknown[] = [];
    DevicePool.emitter.on(DEVICE.CONNECT, d => events.push(d));
    DevicePool.emitter.on(DEVICE.DISCONNECT, d => events.push(d));
    DevicePool.reportDeviceChange([upper]);
    events.length = 0;
    DevicePool.reportDeviceChange([lower]);
    expect(events).toHaveLength(0);
    DevicePool.clearDeviceCache(IOS_L);
    expect(DevicePool.getCachedDevice(IOS_U)).toBeUndefined();

    DevicePool.dispose();
    const [wL, wU, bA, bB, usb] = [
      fake(HEX_L, 'webble'),
      fake(HEX_U, 'webble'),
      fake(B64_A, 'webble'),
      fake(B64_B, 'webble'),
      fake(USB_U, 'webusb'),
    ];
    DevicePool.devicesCache = { [HEX_L]: wL };
    expect([DevicePool.getCachedDevice(HEX_U), DevicePool.getDeviceByPath(HEX_U)]).toEqual([
      undefined,
      undefined,
    ]);
    DevicePool.devicesCache = { [HEX_U]: wU, [HEX_L]: wL, [B64_A]: bA, [B64_B]: bB, [USB_U]: usb };
    DevicePool.clearDeviceCache(HEX_U);
    expect([HEX_U, HEX_L, B64_A, B64_B, USB_L].map(k => DevicePool.getCachedDevice(k))).toEqual([
      undefined,
      wL,
      bA,
      bB,
      undefined,
    ]);

    const connects: unknown[] = [];
    DevicePool.emitter.on(DEVICE.CONNECT, d => connects.push(d));
    const [bleD, webD] = [desc(HEX_L, 'ble'), desc(HEX_L, 'webble')];
    DevicePool.reportDeviceChange([bleD]);
    expect([DevicePool.connectedPool, connects]).toEqual([[bleD], []]);
    DevicePool.reportDeviceChange([webD]);
    expect([DevicePool.connectedPool, connects, DevicePool.disconnectPool]).toEqual([
      [],
      [wL],
      [bleD],
    ]);
  });

  test('lowlevel prefers exact WebBLE over folded BLE, keeps both in either order, and isolates disconnect/clear (P1-A)', async () => {
    setEnv('lowlevel');
    mockTx();
    const created = spyFromDesc(d => {
      jest.spyOn(d, 'connect').mockResolvedValue(true);
      jest.spyOn(d, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(d, 'release').mockResolvedValue(undefined);
    });
    const pair = [desc(HEX_U, 'ble'), desc(HEX_L, 'webble')];
    const res = await DevicePool.getDevices(pair, HEX_L, { onlyConnectBleDevice: true });
    expect(
      res.deviceList.map(d => [d.originalDescriptor.id, d.originalDescriptor.commType])
    ).toEqual([[HEX_L, 'webble']]);

    const a = { id: HEX_U, name: 'Neo', commType: 'ble', debug: false };
    const b = { id: HEX_L, name: 'Neo', commType: 'webble', debug: false };
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      DevicePool.dispose();
      // eslint-disable-next-line no-await-in-loop
      await withCore(async () => {
        await DevicePool.getDevices(order as any, undefined, { onlyConnectBleDevice: true });
        const [cA, cB] = [DevicePool.getCachedDevice(HEX_U), DevicePool.getCachedDevice(HEX_L)];
        expect([cA?.originalDescriptor.commType, cB?.originalDescriptor.commType]).toEqual([
          'ble',
          'webble',
        ]);
        const discs: Device[] = [];
        DevicePool.emitter.on(DEVICE.DISCONNECT, d => discs.push(d));
        DevicePool.emitter.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, { id: HEX_L, connectId: HEX_L });
        expect(discs).toEqual([cB]);
        DevicePool.clearDeviceCache(HEX_L);
        expect([DevicePool.getCachedDevice(HEX_L), DevicePool.getCachedDevice(HEX_U)]).toEqual([
          undefined,
          cA,
        ]);
      });
    }
    expect(created.length).toBeGreaterThan(0);
  });

  test.each([
    ['BLE A -> WebBLE B', [HEX_U, HEX_L]],
    ['WebBLE B -> BLE A', [HEX_L, HEX_U]],
  ])(
    'DeviceList.getDeviceLists(B) only acquires/emits exact WebBLE B, leaving BLE A pending (%s)',
    async (_l, order) => {
      setEnv('lowlevel');
      const byId: Record<string, any> = {
        [HEX_U]: desc(HEX_U, 'ble'),
        [HEX_L]: desc(HEX_L, 'webble'),
      };
      const acquired: string[] = [];
      mockTx({
        enumerate: jest.fn(() => Promise.resolve(order.map(id => byId[id]))),
        acquire: jest.fn(({ uuid }: { uuid: string }) => {
          acquired.push(uuid);
          return uuid === HEX_L
            ? Promise.resolve({ uuid, protocolType: 'V2' })
            : Promise.reject(new Error(`Unexpected acquire ${uuid}`));
        }),
        release: jest.fn(() => Promise.resolve(true)),
      });
      const connects: Device[] = [];
      DevicePool.emitter.on(DEVICE.CONNECT, d => connects.push(d));
      const list = new DeviceList();
      list.connector = initConnector();
      const devs = await list.getDeviceLists(HEX_L, { onlyConnectBleDevice: true });
      expect(devs.map(d => d.originalDescriptor.commType)).toEqual(['webble']);
      expect(acquired.length > 0 && acquired.every(id => id === HEX_L)).toBe(true);
      expect(connects.map(d => d.originalDescriptor.id)).toEqual([HEX_L]);
      expect(DevicePool.connectedPool).toEqual([byId[HEX_U]]);
    }
  );

  test('RequestQueue, PollingStateManager, and preWarm unify RN BLE and isolate lowlevel/WebBLE/USB', async () => {
    const envSpy = setEnv('react-native');
    const q = new RequestQueue();
    const [tU, tM] = [q.createTask(mkM(1, IOS_U)), q.createTask(mkM(2, MAC_U))];
    expect([q.getRequestTasksIdByConnectId(IOS_L), q.abortRequestsByConnectId(IOS_L)]).toEqual([
      [1],
      1,
    ]);
    expect([tU.method.abortSignal?.aborted, tM.method.abortSignal?.aborted]).toEqual([true, false]);
    expect([q.abortRequestsByConnectId(MAC_L), tM.method.abortSignal?.aborted]).toEqual([1, true]);

    q.registerPendingCallbackTask(IOS_U, createDeferred<void>());
    let done = false;
    const wait = q.waitForPendingCallbackTasks(IOS_L).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    q.cancelCallbackTasks(IOS_L);
    await wait;
    expect(done).toBe(true);

    const poll = new PollingStateManager();
    const p1 = poll.start(IOS_U);
    expect(poll.isActive(IOS_L, p1)).toBe(true);
    const p2 = poll.start(IOS_L);
    expect([poll.isActive(IOS_U, p1), poll.isActive(IOS_U, p2)]).toEqual([false, true]);
    poll.stop(IOS_U);
    expect(poll.isActive(IOS_L, p2)).toBe(false);
    const pw = (id: string) => mkM(1, id, 'preInitialize').getPreWarmKey();
    expect(pw(IOS_U)).toBe(pw(IOS_L));

    for (const [env, a, b] of [
      ['react-native', B64_A, B64_B],
      ['lowlevel', HEX_U, HEX_L],
      ['desktop-webusb', USB_U, USB_L],
    ]) {
      envSpy.mockReturnValue(env as never);
      const iq = new RequestQueue();
      const m = mkM(9, a);
      iq.createTask(m);
      expect([
        iq.getRequestTasksIdByConnectId(b),
        iq.abortRequestsByConnectId(b),
        m.abortSignal?.aborted,
      ]).toEqual([[], 0, false]);
      const [pa, pb] = [poll.start(a), poll.start(b)];
      poll.stop(a);
      expect([poll.isActive(a, pa), poll.isActive(b, pb)]).toEqual([false, true]);
      expect(pw(a)).not.toBe(pw(b));
    }
  });

  test('SearchDevices deduplicates RN UUIDs to UPPER, Noble to lower, and namespaces lowlevel by commType', async () => {
    const rn = await runSearch('react-native', [
      { id: IOS_L, name: 'Neo C554', commType: 'ble' },
      { id: IOS_U, name: 'Neo C554', commType: 'ble', bleColorCode: 'E' },
    ]);
    expect(rn.map(d => [d.id, d.connectId, d.bleColorCode, d.deviceType])).toEqual([
      [IOS_U, IOS_U, 'E', 'neo'],
    ]);
    const desktop = await runSearch('desktop-web-ble', [
      { id: NOBLE_U, name: 'Neo 1', commType: 'electron-ble' },
      { id: NOBLE_MAC_U, name: 'Neo 2', commType: 'electron-ble' },
      { id: NOBLE_MAC_L, name: 'Neo 2', commType: 'electron-ble' },
      { id: B64_A, name: 'Neo 3', commType: 'webble' },
      { id: B64_B, name: 'Neo 4', commType: 'webble' },
    ]);
    expect(desktop.map(d => d.connectId)).toEqual([NOBLE_L, NOBLE_MAC_L, B64_A, B64_B]);
    const lowlevel = await runSearch('lowlevel', [
      { id: HEX_U, name: 'Neo 1', commType: 'ble' },
      { id: HEX_L, name: 'Neo 2', commType: 'webble' },
      { id: HEX_U, name: 'Neo 3', commType: 'webble' },
    ]);
    expect(lowlevel.map(d => [d.connectId, d.commType])).toEqual([
      [HEX_U, 'ble'],
      [HEX_L, 'webble'],
      [HEX_U, 'webble'],
    ]);
  });

  test('Core cancel, UI promises, prePendingCallPromises, and transport disconnect match mixed-case BLE', async () => {
    setEnv('react-native');
    mockTx();
    await withCore(async core => {
      const ctx = (core as any).getCoreContext();
      const dev = Device.fromDescriptor(desc(IOS_U, 'ble'));
      dev.mainId = IOS_U;
      const intr = createDeferred<void>();
      const intrSpy = jest.spyOn(dev, 'interruptionFromUser').mockReturnValue(intr.promise);
      const discSpy = jest.spyOn(dev, 'markTransportDisconnected');
      DevicePool.devicesCache = { [IOS_U]: dev };
      const m = mkM(99, IOS_U);
      m.setDevice(dev);
      const task = ctx.requestQueue.createTask(m);
      task.callPromise = createDeferred<void>();
      const callErr = task.callPromise.promise.catch((e: unknown) => e);
      const ui = createDeferred<any>('RECEIVE_PIN', dev);
      const uiErr = ui.promise.catch((e: unknown) => e);
      ctx.uiPromises.push(ui);

      cancel(ctx, IOS_L);
      expect([task.method.abortSignal?.aborted, intrSpy.mock.calls.length]).toEqual([true, 1]);
      expect(ctx.getPrePendingCallPromise(IOS_L)).toBe(intr.promise);
      expect([await callErr, await uiErr].every(Boolean)).toBe(true);
      intr.resolve();
      await intr.promise;
      ctx.removePrePendingCallPromise(IOS_U, intr.promise);
      expect(ctx.getPrePendingCallPromise(IOS_L)).toBeUndefined();

      const discs: unknown[] = [];
      DevicePool.emitter.on(DEVICE.DISCONNECT, d => discs.push(d));
      DevicePool.emitter.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, { id: IOS_L, connectId: IOS_L });
      expect([discSpy.mock.calls.length, discs]).toEqual([1, [dev]]);
      const msg = { id: 100, type: IFRAME.CANCEL, payload: { connectId: IOS_L } } as any;
      expect(await core.handleMessage(msg)).toBeDefined();
    });
  });

  test('lowlevel targeted cancel for WebBLE does not abort or clear UI of an unrelated BLE task with assigned device', async () => {
    setEnv('lowlevel');
    mockTx();
    await withCore(async core => {
      const ctx = (core as any).getCoreContext();
      const bleDev = Device.fromDescriptor(desc(HEX_U, 'ble'));
      bleDev.mainId = HEX_U;
      const intrSpy = jest.spyOn(bleDev, 'interruptionFromUser').mockResolvedValue(undefined);
      const m = mkM(101, HEX_U);
      m.setDevice(bleDev);
      const task = ctx.requestQueue.createTask(m);
      task.callPromise = createDeferred<void>();
      const ui = createDeferred<any>('RECEIVE_PIN', bleDev);
      ctx.uiPromises.push(ui);

      cancel(ctx, HEX_L);

      expect(ctx.requestQueue.getRequestTasksIdByConnectId(HEX_L)).toEqual([]);
      expect(task.method.abortSignal?.aborted).toBe(false);
      expect(ctx.requestQueue.getTask(task.id)).toBe(task);
      expect(intrSpy).not.toHaveBeenCalled();
      expect(ctx.uiPromises).toEqual([ui]);

      cancel(ctx, HEX_U);
      await expect(task.callPromise.promise).rejects.toBeDefined();
      await expect(ui.promise).rejects.toBeDefined();
      expect(task.method.abortSignal?.aborted).toBe(true);
      expect(intrSpy).toHaveBeenCalledTimes(1);
    });
  });

  test('Desktop Noble canonicalizes uppercase-first and omitted-connectId requests to lowercase (P1-B)', async () => {
    setEnv('desktop-web-ble');
    const acquired: string[] = [];
    let round = 0;
    const rounds = [[desc(NOBLE_U, 'electron-ble')], [desc(NOBLE_L, 'electron-ble')]];
    mockTx({
      enumerate: jest.fn(() => Promise.resolve(rounds[Math.min(round++, 1)])),
      acquire: jest.fn(({ uuid }: { uuid: string }) => {
        acquired.push(uuid);
        return uuid === NOBLE_L
          ? Promise.resolve({ uuid, protocolType: 'V2' })
          : Promise.reject(new Error(`Unexpected uppercase Noble id ${uuid}`));
      }),
      release: jest.fn(() => Promise.resolve(true)),
    });
    const created = spyFromDesc();
    await withCore(async core => {
      await callFeat(core, 301, NOBLE_U, true);
      await callFeat(core, 302, NOBLE_L, true);
      expect(created.map(d => d.originalDescriptor.id)).toEqual([NOBLE_L]);
      expect(acquired).toEqual([NOBLE_L, NOBLE_L]);
    });
    DevicePool.dispose();
    acquired.length = 0;
    await withCore(async core => {
      const [r1, r2] = [
        await callFeat(core, 351, undefined, true),
        await callFeat(core, 352, undefined, true),
      ];
      expect([r1.success, r2.success]).toEqual([true, true]);
      expect(acquired.length >= 2 && acquired.every(id => id === NOBLE_L)).toBe(true);
      expect(DevicePool.getCachedDevice(NOBLE_L)?.originalDescriptor.path).toBe(NOBLE_L);
    });
  });

  test('Core isolates lowlevel opaque hex acquires and reuses RN BLE Device while separating WebBLE Base64', async () => {
    const envSpy = setEnv('lowlevel');
    const acquired: string[] = [];
    mockTx({
      acquire: jest.fn(({ uuid }: { uuid: string }) => {
        acquired.push(uuid);
        return Promise.resolve({ uuid, protocolType: 'V2' });
      }),
    });
    const lowCreated = spyFromDesc();
    await withCore(async core => {
      await callFeat(core, 401, HEX_U, true);
      await callFeat(core, 402, HEX_L, true);
      expect([lowCreated.length, acquired]).toEqual([2, [HEX_U, HEX_L]]);
    });
    DevicePool.dispose();
    envSpy.mockReturnValue('react-native' as never);
    const rnCreated = spyFromDesc((dev, d) => {
      jest.spyOn(dev, 'acquire').mockImplementation(() => {
        dev.mainId = d.id;
        return Promise.resolve();
      });
      jest.spyOn(dev, 'hasDeviceAcquire').mockReturnValue(false);
    });
    await withCore(async core => {
      await callFeat(core, 201, IOS_L);
      await callFeat(core, 202, IOS_U);
      await callFeat(core, 203, B64_A);
      await callFeat(core, 204, B64_B);
      expect(rnCreated.map(d => d.originalDescriptor.id)).toEqual([IOS_U, B64_A, B64_B]);
    });
  });
});
