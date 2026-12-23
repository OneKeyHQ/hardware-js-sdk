import { EventEmitter } from 'events';
import { Platform } from 'react-native';
import transportPkg, {
  PROTOCOL_V2_CHANNEL_BLE_UART,
  ProtocolV2,
  TRANSPORT_EVENT,
} from '@onekeyfe/hd-transport';
import { HardwareErrorCode, createDeferred } from '@onekeyfe/hd-shared';

import { getConnectedDeviceIds, onDeviceBondState, pairDevice } from '../BleManager';
import ReactNativeBleTransport, { IOS_PRESENT_DEVICE_CONNECT_TIMEOUT_MS } from '../index';
import { subscribeBleOn } from '../subscribeBleOn';

jest.mock(
  'react-native',
  () => ({
    PermissionsAndroid: {
      PERMISSIONS: { BLUETOOTH_CONNECT: 'c', BLUETOOTH_SCAN: 's' },
      requestMultiple: jest.fn(() => Promise.resolve({ c: 'granted', s: 'granted' })),
    },
    Platform: { OS: 'ios', Version: 33 },
  }),
  { virtual: true }
);
jest.mock('react-native-ble-plx', () => ({
  BleError: class BleError extends Error {},
  BleErrorCode: { DeviceDisconnected: 201, OperationCancelled: 2, OperationTimedOut: 3 },
  BleManager: jest.fn(),
  ConnectionPriority: { Balanced: 0, High: 1 },
  ScanMode: { LowLatency: 2 },
}));
jest.mock('../BleManager', () => ({
  getBondedDevices: jest.fn(() => Promise.resolve([])),
  getConnectedDeviceIds: jest.fn(() => Promise.resolve([])),
  onDeviceBondState: jest.fn(() => Promise.resolve()),
  pairDevice: jest.fn(() => Promise.resolve({ bonded: true, bonding: false })),
}));
jest.mock('../subscribeBleOn', () => ({ subscribeBleOn: jest.fn(() => Promise.resolve()) }));

const SVC = '00000001-0000-1000-8000-00805f9b34fb';
const IOS_U = 'BF0BB072-1234-5678-9ABC-DEF01234C554';
const IOS_L = 'bf0bb072-1234-5678-9abc-def01234c554';
const [MAC_U, MAC_L] = ['AA:BB:CC:DD:EE:FF', 'aa:bb:cc:dd:ee:ff'];

const strF = { fields: { message: { type: 'string', id: 1 } } };
const v1 = { nested: { Success: strF, MessageType: { values: { MessageType_Success: 2 } } } };
const v2Values = {
  MessageType_ProtocolInfoRequest: 60200,
  MessageType_Ping: 60206,
  MessageType_Success: 60207,
};
const v2 = {
  nested: {
    ProtocolInfoRequest: { fields: {} },
    Ping: strF,
    Success: strF,
    MessageType: { values: v2Values },
  },
};
const schemas = {
  protocolV1: transportPkg.parseConfigure(v1),
  protocolV2: transportPkg.parseConfigure(v2),
};
const okFn = (v?: any) => jest.fn(() => Promise.resolve(v));

const createHarness = (id: string, os: 'ios' | 'android' = 'ios') => {
  Object.assign(Platform, { OS: os, Version: os === 'android' ? 33 : undefined });
  const seqs: number[] = [];
  let rxSeq = 0;
  let notifyCb: ((err: Error | null, ch: { value: string } | null) => void) | undefined;
  const write = (b64: string) => {
    seqs.push(Buffer.from(b64, 'base64')[6]);
    rxSeq += 1;
    const opts = { router: PROTOCOL_V2_CHANNEL_BLE_UART, seq: rxSeq };
    const frame = ProtocolV2.encodeFrame(schemas, 'Success', { message: 'ok' }, opts);
    notifyCb?.(null, { value: Buffer.from(frame).toString('base64') });
    return Promise.resolve();
  };
  const device: any = {
    id,
    name: 'Neo 1A2B',
    mtu: 247,
    serviceUUIDs: [SVC],
    isConnected: okFn(true),
    cancelConnection: okFn(),
    onDisconnected: () => ({ remove: jest.fn() }),
  };
  Object.assign(device, {
    connect: okFn(device),
    requestMTU: okFn(device),
    requestConnectionPriority: okFn(device),
  });
  const bleManager = {
    devices: okFn([]),
    connectedDevices: okFn([device]),
    connectToDevice: okFn(device),
    cancelTransaction: okFn(),
    cancelDeviceConnection: okFn(),
    stopDeviceScan: okFn(),
  };
  const tx = new ReactNativeBleTransport({ scanTimeout: 5 });
  const emitter = new EventEmitter();
  const wCh: any = {
    isWritableWithoutResponse: true,
    writeWithResponse: jest.fn(write),
    writeWithoutResponse: jest.fn(write),
  };
  const nCh: any = {
    isNotifiable: true,
    monitor: jest.fn(cb => {
      notifyCb = cb;
      return { remove: jest.fn() };
    }),
  };
  tx.blePlxManager = bleManager as any;
  tx.resolveCharacteristics = okFn({ writeCharacteristic: wCh, notifyCharacteristic: nCh });
  tx.init({ debug: jest.fn(), error: jest.fn() }, emitter);
  tx.configure(v1);
  tx.configureProtocolV2(v2);
  return { tx, emitter, device, bleManager, seqs };
};

describe('ReactNativeBleTransport BLE connectId canonicalization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(subscribeBleOn).mockResolvedValue(undefined as never);
    Object.assign(Platform, { OS: 'ios', Version: undefined });
  });

  test.each([
    ['connected-first', true],
    ['scan-first', false],
  ])(
    'enumerate() deduplicates lowercase ble-utils + uppercase ble-plx to 1 UPPERCASE entry (%s)',
    async (_o, connFirst) => {
      const mfg = Buffer.from([0x45, 0, 0, 0, 0]).toString('base64');
      const conn = [{ id: IOS_L, name: 'Neo C554', localName: null, serviceUUIDs: [SVC] }] as never;
      const scan = {
        id: IOS_U,
        name: 'Neo C554',
        localName: 'Neo C554',
        serviceUUIDs: [SVC],
        manufacturerData: mfg,
      };
      const defer = (late: boolean, fn: () => void) =>
        late ? setTimeout(fn, 2) : queueMicrotask(fn);
      jest.mocked(getConnectedDeviceIds).mockImplementationOnce(
        () =>
          new Promise(res => {
            defer(!connFirst, () => res(conn));
          })
      );
      const tx = new ReactNativeBleTransport({ scanTimeout: 15 });
      tx.blePlxManager = {
        startDeviceScan: jest.fn((_u, _o, cb) => {
          defer(connFirst, () => cb(null, scan));
        }),
        stopDeviceScan: okFn(),
      } as never;
      tx.init({ debug: jest.fn(), error: jest.fn() }, new EventEmitter());

      const devs = await tx.enumerate();
      expect(devs).toHaveLength(1);
      expect(devs[0]).toMatchObject({ id: IOS_U, name: 'Neo C554', bleColorCode: 'E' });
      const seen = (tx as any).iosLastAdvertisedAt;
      expect([seen.has(IOS_U), seen.has(IOS_L)]).toEqual([true, false]);
    }
  );

  test('inbound lowercase iOS UUID hits native uppercase cache, sighting timeout, V2 link, and lifecycle ops', async () => {
    const { tx, emitter, device, bleManager, seqs } = createHarness(IOS_U, 'ios');
    (tx as any).iosLastAdvertisedAt.set(IOS_U, Date.now());
    device.isConnected.mockResolvedValueOnce(false);
    const discs: any[] = [];
    emitter.on(TRANSPORT_EVENT.DEVICE_DISCONNECT, e => discs.push(e));
    const okRes = { type: 'Success', message: { message: 'ok' } };
    const v2Res = { uuid: IOS_U, protocolType: 'V2' };
    try {
      expect(await tx.acquire({ uuid: IOS_L, expectedProtocol: 'V2' })).toEqual(v2Res);
      expect(bleManager.devices).toHaveBeenCalledWith([IOS_U]);
      expect(bleManager.connectedDevices).toHaveBeenCalledTimes(1);
      expect(bleManager.connectToDevice).not.toHaveBeenCalled();
      const timeoutOpt = expect.objectContaining({
        timeout: IOS_PRESENT_DEVICE_CONNECT_TIMEOUT_MS,
      });
      expect(device.connect).toHaveBeenCalledWith(timeoutOpt);
      expect([tx.getProtocolType(IOS_L), tx.getProtocolType(IOS_U)]).toEqual(['V2', 'V2']);

      expect(await tx.acquire({ uuid: IOS_U, expectedProtocol: 'V2' })).toEqual(v2Res);
      expect(await tx.call(IOS_L, 'Ping', { message: 'l' })).toEqual(okRes);
      expect(await tx.call(IOS_U, 'Ping', { message: 'u' })).toEqual(okRes);
      expect(seqs).toEqual([1, 2, 3]);

      const rel = tx.release(IOS_L, true);
      expect((tx as any).lifecycleOperations.has(IOS_U)).toBe(true);
      await rel;
      expect(bleManager.cancelTransaction).toHaveBeenCalledWith(IOS_U);
    } finally {
      await tx.disconnect(IOS_U);
    }
    expect(discs.every(e => e.connectId === IOS_U)).toBe(true);
  });

  test('inbound lowercase Android MAC always passes UPPERCASE MAC to native bonding and BLE PLX APIs', async () => {
    const { tx, device, bleManager } = createHarness(MAC_U, 'android');
    device.isConnected.mockResolvedValueOnce(false);
    jest.mocked(pairDevice).mockResolvedValueOnce({ bonded: false, bonding: true });
    jest.mocked(onDeviceBondState).mockResolvedValueOnce(undefined);
    bleManager.devices.mockResolvedValueOnce([]);
    bleManager.connectedDevices.mockResolvedValueOnce([]);
    try {
      const acq = await tx.acquire({ uuid: MAC_L, expectedProtocol: 'V2' });
      expect(acq).toEqual({ uuid: MAC_U, protocolType: 'V2' });
      expect(pairDevice).toHaveBeenCalledWith(MAC_U);
      const bondArgs = [MAC_U, expect.any(AbortSignal), expect.any(Object)];
      expect(onDeviceBondState).toHaveBeenCalledWith(...bondArgs);
      expect(bleManager.devices).toHaveBeenCalledWith([MAC_U]);
      expect(bleManager.connectToDevice).toHaveBeenCalledWith(MAC_U, expect.any(Object));
    } finally {
      await tx.disconnect(MAC_L);
    }
    expect(bleManager.cancelDeviceConnection).toHaveBeenCalledWith(MAC_U);
    expect(bleManager.cancelTransaction).toHaveBeenCalledWith(MAC_U);
  });

  test('cancel() with lowercase UUID settles and disconnects in-flight uppercase V1 runPromise', async () => {
    const { tx, bleManager } = createHarness(IOS_U, 'ios');
    const pending = createDeferred<string>();
    const err = pending.promise.catch(e => e);
    tx.runPromise = pending;
    (tx as any).runPromiseDeviceId = IOS_U;
    await tx.cancel(IOS_L);
    expect(await err).toMatchObject({ errorCode: HardwareErrorCode.CallQueueActionCancelled });
    expect([tx.runPromise, (tx as any).runPromiseDeviceId]).toEqual([null, null]);
    expect(bleManager.cancelDeviceConnection).toHaveBeenCalledWith(IOS_U);
  });
});
