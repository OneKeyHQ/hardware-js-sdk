import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import {
  DeviceModelId,
  LEDGER_VENDOR_ID,
  NoAccessibleDeviceError,
  StaticDeviceModelDataSource,
  noopLoggerFactory,
} from '@ledgerhq/device-management-kit';
import { skip } from 'rxjs';
import ts from 'typescript';

import { patchLedgerWebHidTransportDiscovery } from '../LedgerWebHidConnector';

import type { TransportDiscoveredDevice } from '@ledgerhq/device-management-kit';
import type { WebHidTransport } from '@ledgerhq/device-transport-kit-web-hid';

const models = new StaticDeviceModelDataSource();
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(r => (resolve = r)), resolve };
};
const makeHid = (id?: DeviceModelId) => {
  const m = id && models.getDeviceModel({ id });
  return { vendorId: LEDGER_VENDOR_ID, productId: m ? m.usbProductId * 256 : 0x4242 };
};

type IMockHid = ReturnType<typeof makeHid>;
type ITestTransport = Pick<WebHidTransport, 'listenToAvailableDevices' | 'destroy'> & {
  updateTransportDiscoveredDevices: () => Promise<void>;
  mapHIDDeviceToTransportDiscoveredDevice: (device: IMockHid) => TransportDiscoveredDevice;
};
type TransportCtor = new (...args: ConstructorParameters<typeof WebHidTransport>) => ITestTransport;

// Jest skips this ESM-only package; transpile its local ESM graph to CJS.
function loadEsm(file: string): Record<string, unknown> {
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions }).outputText;
  const nodeReq = createRequire(file);
  const req = (s: string): unknown => {
    if (s === '@sentry/minimal') return { captureException: jest.fn() };
    return s.startsWith('.') ? loadEsm(path.resolve(path.dirname(file), `${s}.js`)) : nodeReq(s);
  };
  const mod: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  new Function('require', 'exports', code)(req, mod);
  return mod;
}

const Transport = (() => {
  const rel =
    'node_modules/@ledgerhq/device-transport-kit-web-hid/lib/esm/api/transport/WebHidTransport.js';
  for (let cur = __dirname; ; cur = path.dirname(cur)) {
    const file = path.join(cur, rel);
    if (fs.existsSync(file)) return loadEsm(file).WebHidTransport as TransportCtor;
    if (path.dirname(cur) === cur) throw new Error(`Unable to locate ${rel}`);
  }
})();

describe('patchLedgerWebHidTransportDiscovery', () => {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const getDevices = jest.fn<Promise<IMockHid[]>, []>();
  const loggerError = jest.fn();
  let transport: ITestTransport;
  let sub: { unsubscribe: () => void } | undefined;
  let snapshots: TransportDiscoveredDevice[][];

  const refresh = () => transport.updateTransportDiscoveredDevices();
  const spyMap = () => jest.spyOn(transport, 'mapHIDDeviceToTransportDiscoveredDevice');
  const latestModels = () => snapshots[snapshots.length - 1]?.map(d => d.deviceModel.id);
  const listen = () =>
    new Promise<void>(resolve => {
      const onData = (d: TransportDiscoveredDevice[]) => {
        snapshots.push(d);
        resolve();
      };
      sub = transport.listenToAvailableDevices().pipe(skip(1)).subscribe(onData);
    });

  beforeEach(() => {
    getDevices.mockReset().mockResolvedValue([]);
    loggerError.mockClear();
    const hid = Object.assign(new EventTarget(), { getDevices });
    Object.defineProperty(globalThis, 'navigator', { value: { hid }, configurable: true });
    const logger = (tag: string) => ({ ...noopLoggerFactory(tag), error: loggerError });
    transport = patchLedgerWebHidTransportDiscovery(
      new Transport(models, logger, jest.fn(), jest.fn())
    );
    snapshots = [];
  });

  afterEach(() => {
    sub?.unsubscribe();
    transport.destroy();
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });

  it.each(['refresh', 'destroy'] as const)('ignores stale snapshot after %s', async action => {
    await listen();
    const pending = deferred<IMockHid[]>();
    getDevices.mockReturnValueOnce(pending.promise);
    const first = refresh();
    if (action === 'destroy') transport.destroy();
    else {
      getDevices.mockResolvedValueOnce([makeHid(DeviceModelId.STAX)]);
      await refresh();
    }
    const [count, mapSpy] = [snapshots.length, spyMap()];
    pending.resolve([makeHid(DeviceModelId.NANO_X)]);
    await first;
    expect(mapSpy).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(count);
    expect(latestModels()).toEqual(action === 'refresh' ? [DeviceModelId.STAX] : []);
  });

  it.each(['Left', 'throw'] as const)('does not advance generation on %s failure', async mode => {
    const flex = makeHid(DeviceModelId.FLEX);
    getDevices.mockResolvedValueOnce([flex]);
    await listen();
    const unplug = deferred<IMockHid[]>();
    getDevices.mockReturnValueOnce(unplug.promise);
    const first = refresh();
    const err = new Error('refresh failed');
    if (mode === 'Left') {
      getDevices.mockRejectedValueOnce(err);
      await refresh();
      expect(loggerError).toHaveBeenCalledWith('Error while getting accessible device', {
        data: { error: expect.any(NoAccessibleDeviceError) },
      });
    } else {
      getDevices.mockResolvedValueOnce([flex]);
      spyMap().mockImplementationOnce(() => {
        throw err;
      });
      await expect(refresh()).rejects.toBe(err);
    }
    expect(latestModels()).toEqual([DeviceModelId.FLEX]);
    unplug.resolve([]);
    await first;
    expect(latestModels()).toEqual([]);
  });

  it.each(['instance', 'cross-realm'] as const)('skips unknown 0x2c97 PID (%s)', async mode => {
    const [unknown, nanoX] = [makeHid(), makeHid(DeviceModelId.NANO_X)];
    getDevices.mockResolvedValueOnce([unknown, nanoX]);
    if (mode === 'cross-realm') {
      const orig = transport.mapHIDDeviceToTransportDiscoveredDevice.bind(transport);
      spyMap().mockImplementation(d => {
        if (d !== unknown) return orig(d);
        throw Object.assign(new Error('cross-realm'), { _tag: 'DeviceNotRecognizedError' });
      });
    }
    await listen();
    expect(latestModels()).toEqual([DeviceModelId.NANO_X]);
  });
});
