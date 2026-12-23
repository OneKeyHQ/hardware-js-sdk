import { EventEmitter } from 'events';
import {
  HardwareErrorCode,
  createHwkError,
  rehydrateElectronBleErrors,
} from '@onekeyfe/hwk-adapter-core';

import { NobleBleHandler } from '../NobleBleHandler';
import {
  createThirdPartyBleIpcErrorResponse,
  initThirdPartyBleSupport,
  withThirdPartyBleIpcErrors,
} from '../main';
import {
  THIRD_PARTY_BLE_CHANNELS,
  THIRD_PARTY_BLE_DEVICE_TTL_MS,
  THIRD_PARTY_BLE_SCAN_IDLE_STOP_MS,
  isThirdPartyBleIpcErrorResponse,
} from '../constants';

import type { NobleBleHandlerOptions, NoblePeripheralLike } from '../NobleBleHandler';

/* eslint-disable @typescript-eslint/no-explicit-any */

// The payloads the Trezor and Ledger connectors send over IPC; the handler only
// serves them because its default vendor allowlist accepts them.
const TREZOR_BLE_UUIDS = {
  service: '8c000001-a59b-4d58-a9ad-073df69fa1b1',
  write: '8c000002-a59b-4d58-a9ad-073df69fa1b1',
  notify: '8c000003-a59b-4d58-a9ad-073df69fa1b1',
};

const PADDED_VENDOR = {
  vendor: 'trezor',
  match: {
    serviceUuids: [TREZOR_BLE_UUIDS.service],
    namePatterns: ['\\bTrezor\\b', '\\bSafe\\s*7\\b|\\bT3W1\\b'],
  },
};

const PADDED_PROFILE = {
  vendor: PADDED_VENDOR.vendor,
  serviceUuid: TREZOR_BLE_UUIDS.service,
  writeUuid: TREZOR_BLE_UUIDS.write,
  notifyUuid: TREZOR_BLE_UUIDS.notify,
  write: { mode: 'padded' as const, chunkSize: 244, chunkDelayMs: 5 },
};

const ledgerGatt = (model: string) => ({
  serviceUuid: `13d63400-2c97-${model}-0000-4c6564676572`,
  notifyUuid: `13d63400-2c97-${model}-0001-4c6564676572`,
  writeUuid: `13d63400-2c97-${model}-0002-4c6564676572`,
  writeCmdUuid: `13d63400-2c97-${model}-0003-4c6564676572`,
});

const LEDGER_NANO_X = ledgerGatt('0004');

const LEDGER_PROFILE = {
  vendor: 'ledger',
  serviceUuid: LEDGER_NANO_X.serviceUuid,
  writeUuid: LEDGER_NANO_X.writeUuid,
  notifyUuid: LEDGER_NANO_X.notifyUuid,
  write: { mode: 'raw' as const, maxLength: 255 },
};

class FakeCharacteristic extends EventEmitter {
  subscribeAsync = jest.fn(async () => undefined);

  unsubscribeAsync = jest.fn(async () => undefined);

  writeAsync = jest.fn(async (_data: Buffer, _withoutResponse: boolean) => undefined);

  constructor(public readonly uuid: string) {
    super();
  }
}

class FakePeripheral extends EventEmitter {
  state = 'disconnected';

  rssi = -55;

  connectAsync = jest.fn(async () => {
    this.state = 'connected';
  });

  disconnectAsync = jest.fn(async () => {
    this.state = 'disconnected';
    this.emit('disconnect');
  });

  writeChar = new FakeCharacteristic(TREZOR_BLE_UUIDS.write);

  notifyChar = new FakeCharacteristic(TREZOR_BLE_UUIDS.notify);

  discoverSomeServicesAndCharacteristicsAsync = jest.fn(async () => ({
    characteristics: [this.writeChar, this.notifyChar],
  }));

  constructor(
    public readonly id: string,
    public readonly advertisement: { localName?: string; serviceUuids?: string[] }
  ) {
    super();
  }
}

const ledgerPeripheral = (id: string, gatt = LEDGER_NANO_X, localName = 'Ledger fixture') => {
  const peripheral = new FakePeripheral(id, { localName, serviceUuids: [gatt.serviceUuid] });
  peripheral.writeChar = new FakeCharacteristic(gatt.writeUuid);
  peripheral.notifyChar = new FakeCharacteristic(gatt.notifyUuid);
  return peripheral;
};

class FakeNoble extends EventEmitter {
  state = 'poweredOn';

  private readonly peripherals: FakePeripheral[];

  scanning = false;

  startScanningAsync = jest.fn(async () => {
    this.scanning = true;
    // Simulate discovery synchronously.
    for (const p of this.peripherals) this.emit('discover', p);
  });

  stopScanningAsync = jest.fn(async () => {
    this.scanning = false;
  });

  constructor(peripherals: FakePeripheral[] = []) {
    super();
    this.peripherals = peripherals;
  }
}

class FakeIpcMain {
  readonly handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();

  handle(
    channel: string,
    listener: (event: unknown, ...args: any[]) => Promise<unknown> | unknown
  ): void {
    this.handlers.set(channel, listener);
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }

  invoke(channel: string, ...args: any[]): Promise<unknown> {
    const h = this.handlers.get(channel);
    if (!h) throw new Error(`No handler registered for ${channel}`);
    return Promise.resolve(h({} as unknown, ...args));
  }
}

const flush = () =>
  new Promise<void>(resolve => {
    setImmediate(resolve);
  });

// Fake timers only: lets a pending connect get through its 300ms radio-settle delay.
async function settle() {
  await flush();
  jest.advanceTimersByTime(300);
  await flush();
}

const makeHandler = (
  noble: FakeNoble,
  options: Omit<NobleBleHandlerOptions, 'nobleFactory'> = {}
) => new NobleBleHandler({ nobleFactory: () => noble, ...options });

async function connectedHandler() {
  const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
  const handler = new NobleBleHandler({ nobleFactory: () => new FakeNoble([peripheral]) });
  await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
  await handler.connect('id-1', PADDED_PROFILE);
  return { peripheral, handler };
}

describe('NobleBleHandler', () => {
  test('keeps one vendor GATT and unpadded frames separate from another padded profile', async () => {
    const { serviceUuid } = LEDGER_NANO_X;
    const ledger = ledgerPeripheral('ledger-fixture');
    const trezor = new FakePeripheral('trezor-fixture', { localName: 'Trezor Safe 7' });
    const handler = makeHandler(new FakeNoble([ledger, trezor]));
    expect((await handler.scan(PADDED_VENDOR)).map(device => device.id)).toEqual([
      'trezor-fixture',
    ]);
    expect(
      (await handler.scan({ vendor: 'ledger', match: { serviceUuids: [serviceUuid] } })).map(
        device => device.id
      )
    ).toEqual(['ledger-fixture']);
    await handler.connect(ledger.id, LEDGER_PROFILE);
    await handler.write(ledger.id, '0800000000');
    expect(ledger.writeChar.writeAsync).toHaveBeenCalledWith(
      Buffer.from('0800000000', 'hex'),
      false
    );
    // The renderer negotiates the frame size per connection, so anything the
    // single-byte MTU field can express has to get through unpadded.
    await handler.write(ledger.id, '00'.repeat(21));
    expect(ledger.writeChar.writeAsync).toHaveBeenLastCalledWith(
      Buffer.from('00'.repeat(21), 'hex'),
      false
    );
    await expect(handler.write(ledger.id, '00'.repeat(256))).rejects.toThrow(
      'Invalid BLE frame for ledger'
    );
    await expect(handler.write(ledger.id, '0')).rejects.toThrow('Invalid BLE frame for ledger');
    await handler.dispose();
  });

  test('forwards OS Bluetooth state changes over IPC until the renderer is disposed', async () => {
    const noble = new FakeNoble();
    const send = jest.fn();
    const support = initThirdPartyBleSupport(
      { send },
      {
        ipcMain: new FakeIpcMain(),
        nobleFactory: () => noble,
      }
    );

    await support.handler.checkAvailability();
    noble.emit('stateChange', 'poweredOff');
    expect(send).toHaveBeenCalledWith(THIRD_PARTY_BLE_CHANNELS.availabilityChanged, 'poweredOff');

    await support.dispose();
    noble.emit('stateChange', 'poweredOn');
    expect(send).toHaveBeenCalledTimes(1);
    expect(noble.listenerCount('stateChange')).toBe(0);
  });

  test('scan starts a continuous scan and returns the current snapshot', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble([peripheral]);
    const handler = makeHandler(noble);

    const devices = await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    expect(devices).toEqual([
      expect.objectContaining({ id: 'id-1', name: 'Trezor Safe 7', rssi: -55 }),
    ]);
    // Unfiltered: noble's Windows backend drops ADV packets that carry only a name.
    expect(noble.startScanningAsync).toHaveBeenCalledWith([], true);

    // A second poll reuses the running scan rather than restarting it.
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    expect(noble.startScanningAsync).toHaveBeenCalledTimes(1);

    await handler.stopScan();
  });

  test('scan is unfiltered, so non-Trezor devices are filtered out here', async () => {
    const trezor = new FakePeripheral('id-trezor', { localName: 'Trezor Safe 7 (8S9)' });
    const other = new FakePeripheral('id-other', { localName: 'Some Headphones' });
    const handler = makeHandler(new FakeNoble([trezor, other]));

    const devices = await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    expect(devices.map(d => d.id)).toEqual(['id-trezor']);

    await handler.stopScan();
  });

  test('a connected device that stopped advertising still appears in scan results', async () => {
    // A Safe 7 stops advertising while it holds a link.
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble([peripheral]);
    const handler = makeHandler(noble);

    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    await handler.connect('id-1', PADDED_PROFILE);

    // The link is up: the device no longer advertises...
    (noble as any).peripherals.length = 0;
    // ...and the discovery cache from the earlier scan is gone.
    await handler.stopScan();

    const devices = await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    expect(devices.map(d => ({ id: d.id, state: d.state }))).toEqual([
      { id: 'id-1', state: 'connected' },
    ]);

    await handler.disconnect('id-1');
    await handler.stopScan();
  });

  test('a legacy serviceUuids-only scan still matches on the advertised uuid', async () => {
    // Older renderers send `serviceUuids` with no `match`. They keep working,
    // but only for devices that actually advertise the uuid.
    const peripheral = new FakePeripheral('id-1', {
      localName: 'anything',
      serviceUuids: [TREZOR_BLE_UUIDS.service],
    });
    const handler = makeHandler(new FakeNoble([peripheral]));

    const devices = await handler.scan({
      vendor: 'trezor',
      serviceUuids: [TREZOR_BLE_UUIDS.service],
      durationMs: 0,
    });

    expect(devices.map(d => d.id)).toEqual(['id-1']);
    await handler.stopScan();
  });

  test('connect falls back to connect-by-id when the device is not discoverable', async () => {
    // Regression: a bonded Safe 7 stops advertising, so connect must reach it by id.
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    // Empty: the device is not advertising, so no scan will ever surface it.
    const noble = new FakeNoble([]);
    (noble as any).connectAsync = jest.fn(async (id: string) => {
      expect(id).toBe('id-1');
      return peripheral;
    });
    const handler = makeHandler(noble);

    const result = await handler.connect('id-1', PADDED_PROFILE);

    expect(result).toEqual({ id: 'id-1', name: 'Trezor Safe 7' });
    expect((noble as any).connectAsync).toHaveBeenCalledWith('id-1');
    expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalled();

    await handler.disconnect('id-1');
  }, 15_000);

  test('scoped scan release leaves another vendor discovery running', async () => {
    const noble = new FakeNoble([]);
    const handler = makeHandler(noble);
    await handler.scan({ vendor: 'trezor' });
    await handler.scan({ vendor: 'ledger' });
    await handler.stopScan('trezor');
    expect(noble.stopScanningAsync).not.toHaveBeenCalled();
    await handler.stopScan('ledger');
    expect(noble.stopScanningAsync).toHaveBeenCalledTimes(1);
  });

  test('Windows keeps the selected peripheral and services through an offline pairing window', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const peripheral = ledgerPeripheral('ledger');
    const noble = new FakeNoble([peripheral]);
    const handler = makeHandler(noble);
    try {
      await handler.scan({ vendor: 'ledger' });
      peripheral.advertisement.serviceUuids = [];
      noble.emit('discover', peripheral);
      expect((await handler.scan({ vendor: 'ledger' }))[0].advertisedServiceUuids).toContain(
        LEDGER_NANO_X.serviceUuid
      );
      await handler.stopScan('ledger');
      jest.advanceTimersByTime(13_000);
      expect(handler.getDevice('ledger')?.advertisedServiceUuids).toContain(
        LEDGER_NANO_X.serviceUuid
      );
      const connecting = handler.connect('ledger', LEDGER_PROFILE);
      await settle();
      await expect(connecting).resolves.toMatchObject({ id: 'ledger' });
      expect(noble.startScanningAsync).toHaveBeenCalledTimes(1);
      expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
    } finally {
      await handler.dispose();
      Object.defineProperty(process, 'platform', { value: originalPlatform });
      jest.useRealTimers();
    }
  });

  test('non-Windows scan release still clears discovery targets', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const peripheral = ledgerPeripheral('ledger');
    const handler = makeHandler(new FakeNoble([peripheral]));
    try {
      await handler.scan({ vendor: 'ledger' });
      expect(handler.getDevice('ledger')).not.toBeNull();
      await handler.stopScan('ledger');
      expect(handler.getDevice('ledger')).toBeNull();
    } finally {
      await handler.dispose();
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  test('retains the native service-discovery error in a canonical connection failure', async () => {
    const peripheral = ledgerPeripheral('ledger');
    const handler = makeHandler(new FakeNoble([peripheral]));
    try {
      await handler.scan({ vendor: 'ledger' });
      peripheral.discoverSomeServicesAndCharacteristicsAsync.mockRejectedValueOnce(
        new Error('Windows GATT service discovery failed with status 3')
      );
      await expect(handler.connect('ledger', LEDGER_PROFILE)).rejects.toMatchObject({
        code: HardwareErrorCode.BleConnectFailed,
        message: 'Windows GATT service discovery failed with status 3',
      });
    } finally {
      await handler.dispose();
    }
  });

  test('targeted pairing cancellation preserves other vendors and same-vendor devices', async () => {
    const first = new FakePeripheral('first', { localName: 'Trezor Safe 7' });
    const second = new FakePeripheral('second', { localName: 'Trezor Safe 7' });
    const ledger = ledgerPeripheral('ledger', LEDGER_NANO_X, 'Ledger');
    const handler = makeHandler(new FakeNoble([first, second, ledger]));
    await handler.scan({ ...PADDED_VENDOR });
    await handler.connect('first', PADDED_PROFILE);
    await handler.connect('second', PADDED_PROFILE);
    await handler.connect('ledger', LEDGER_PROFILE);
    await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor, id: 'first' });
    expect(first.disconnectAsync).toHaveBeenCalled();
    expect(second.disconnectAsync).not.toHaveBeenCalled();
    expect(ledger.disconnectAsync).not.toHaveBeenCalled();
    await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor });
    expect(second.disconnectAsync).toHaveBeenCalled();
    expect(ledger.disconnectAsync).not.toHaveBeenCalled();
    await handler.disconnect('ledger');
  });

  test('cancelPairing ends a connect still waiting on the OS pairing window', async () => {
    // Pairing happens inside connectAsync, so the device is not in _connected yet.
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.connectAsync = jest.fn(
      () =>
        new Promise<void>(() => {
          // Never settles: the OS pairing dialog is still open.
        })
    );
    const handler = makeHandler(new FakeNoble([peripheral]), { connectTimeoutMs: 60_000 });
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });

    const pending = handler.connect('id-1', PADDED_PROFILE);
    const settled = pending.then(
      () => 'resolved',
      (error: Error) => error.message
    );
    // Let _connectInner get past its settle delay and into connectAsync.
    await new Promise(resolve => {
      setTimeout(resolve, 350);
    });

    await handler.cancelPairing({ vendor: 'another-vendor' });
    expect(peripheral.disconnectAsync).not.toHaveBeenCalled();
    await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor, id: 'id-1' });
    await expect(settled).resolves.toMatch(/connect cancelled/);
  });

  test('a connect that outlives its timeout is torn down, not committed', async () => {
    // Promise.race only rejects the caller; noble's connectAsync keeps running.
    // If its late success were committed to _connected, the handler would hold
    // a GATT link nobody owns — and a linked Safe 7 stops advertising, so every
    // retry would dead-end until app restart.
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.connectAsync = jest.fn(async () => {
      // Resolves well after the caller's timeout below.
      await new Promise(resolve => {
        setTimeout(resolve, 400);
      });
      peripheral.state = 'connected';
    });
    const noble = new FakeNoble([peripheral]);
    const handler = makeHandler(noble, {
      // Fires while connectAsync is in flight: _connectInner spends 300ms in
      // the settle delay first, and connectAsync itself takes 400ms more.
      connectTimeoutMs: 400,
    });
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 }); // put the peripheral in the cache

    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toThrow(/timed out/);

    // Let the late connectAsync success and the abandoned-path teardown settle.
    await new Promise(resolve => {
      setTimeout(resolve, 700);
    });

    // The late success must not have been committed,
    await expect(handler.subscribe('id-1')).rejects.toThrow(/not connected/i);
    // and the link it opened must have been torn down again.
    expect(peripheral.disconnectAsync).toHaveBeenCalled();
    expect(peripheral.state).toBe('disconnected');

    await handler.stopScan();
  }, 10_000);

  test('connect discovers chars and write splits into chunks', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const handler = makeHandler(new FakeNoble([peripheral]));
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });

    // chunkSize travels with the connect profile; the vendor allowlist pins it to 244.
    await handler.connect('id-1', PADDED_PROFILE);
    expect(peripheral.connectAsync).toHaveBeenCalled();
    expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalled();

    const hex = 'ab'.repeat(600); // 600 bytes → 3 packets at chunkSize 244
    await handler.write('id-1', hex);
    expect(peripheral.writeChar.writeAsync).toHaveBeenCalledTimes(3);
    // Every packet is padded to the full chunkSize — Trezor BLE firmware
    // expects fixed-size packets; a short final packet is dropped.
    const { calls } = peripheral.writeChar.writeAsync.mock;
    expect(calls[0][0].length).toBe(244);
    expect(calls[2][0].length).toBe(244);
    // last packet = 112 bytes of data (0xab) + 132 bytes of zero padding
    const last = calls[2][0];
    expect(last.subarray(0, 112).equals(Buffer.alloc(112, 0xab))).toBe(true);
    expect(last.subarray(112).equals(Buffer.alloc(132, 0x00))).toBe(true);
  });

  test('subscribe wires notification forwarding', async () => {
    const { peripheral, handler } = await connectedHandler();

    const received: Array<[string, string]> = [];
    handler.setNotificationListener((id, hex) => received.push([id, hex]));
    await handler.subscribe('id-1');

    peripheral.notifyChar.emit('data', Buffer.from([0xde, 0xad, 0xbe, 0xef]), true);
    expect(received).toEqual([['id-1', 'deadbeef']]);
  });

  test('explicit disconnect does NOT fire unexpected-disconnect event', async () => {
    const { handler } = await connectedHandler();

    const onDisc = jest.fn();
    handler.setDisconnectedListener(onDisc);

    await handler.disconnect('id-1');
    expect(onDisc).not.toHaveBeenCalled();
  });

  test('unexpected peripheral disconnect fires the listener', async () => {
    const { peripheral, handler } = await connectedHandler();

    const onDisc = jest.fn();
    handler.setDisconnectedListener(onDisc);

    // Simulate physical disconnect (peripheral emits 'disconnect' without an
    // explicit disconnect() call).
    peripheral.emit('disconnect');
    expect(onDisc).toHaveBeenCalledWith('id-1');
  });

  test('a disconnect that returns after a reconnect leaves the new link alone', async () => {
    const { peripheral, handler } = await connectedHandler();

    // Hold the explicit disconnect open so a reconnect can commit a new entry
    // for the same id while the old flow is still awaiting.
    let releaseDisconnect: () => void = () => undefined;
    peripheral.disconnectAsync.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          releaseDisconnect = () => {
            peripheral.state = 'disconnected';
            resolve(undefined);
          };
        })
    );
    const staleDisconnect = handler.disconnect('id-1');

    await handler.connect('id-1', PADDED_PROFILE);
    const received: Array<[string, string]> = [];
    handler.setNotificationListener((id, hex) => received.push([id, hex]));
    await handler.subscribe('id-1');
    const onDisc = jest.fn();
    handler.setDisconnectedListener(onDisc);

    releaseDisconnect();
    await staleDisconnect;

    peripheral.notifyChar.emit('data', Buffer.from([0x01, 0x02]), true);
    expect(received).toEqual([['id-1', '0102']]);
    peripheral.emit('disconnect');
    expect(onDisc).toHaveBeenCalledWith('id-1');
  });
});

describe('vendor allowlist', () => {
  test.each([undefined, {}, { vendor: 'heart-rate' }, { vendor: '__proto__' }, { vendor: 7 }])(
    'scan rejects an unregistered vendor (%p) before touching the radio',
    async options => {
      const noble = new FakeNoble([new FakePeripheral('id-1', { localName: 'Trezor Safe 7' })]);
      const factory = jest.fn(() => noble);
      const handler = new NobleBleHandler({ nobleFactory: factory });
      await expect(handler.scan(options as any)).rejects.toThrow('Unsupported BLE vendor');
      expect(factory).not.toHaveBeenCalled();
      expect(noble.startScanningAsync).not.toHaveBeenCalled();
      // No owner was left behind: a registered vendor's scan and release work as usual.
      await handler.scan(PADDED_VENDOR);
      await handler.stopScan(PADDED_VENDOR.vendor);
      expect(noble.scanning).toBe(false);
      await handler.dispose();
    }
  );

  test('a trezor scan keeps only Trezor peripherals whatever name patterns the renderer sends', async () => {
    const trezor = new FakePeripheral('trezor', { localName: 'Trezor Safe 7 (8S9)' });
    const t3w1 = new FakePeripheral('t3w1', { localName: 'trezor t3w1' });
    const byUuid = new FakePeripheral('by-uuid', {
      localName: 'unnamed',
      serviceUuids: [TREZOR_BLE_UUIDS.service.toUpperCase()],
    });
    const otherModel = new FakePeripheral('safe-5', { localName: 'Trezor Safe 5' });
    const speaker = new FakePeripheral('speaker', { localName: 'Speaker' });
    const ledger = ledgerPeripheral('ledger');
    const handler = makeHandler(new FakeNoble([trezor, t3w1, byUuid, otherModel, speaker, ledger]));
    const devices = await handler.scan({
      vendor: 'trezor',
      match: {
        serviceUuids: [TREZOR_BLE_UUIDS.service, LEDGER_NANO_X.serviceUuid],
        namePatterns: ['.*'],
      },
    });
    expect(devices.map(d => d.id).sort()).toEqual(['by-uuid', 't3w1', 'trezor']);
    await handler.dispose();
  });

  test('renderer name patterns are never compiled', async () => {
    // '(a+)+$' backtracks exponentially on this name; running it would stall the main process.
    const victim = new FakePeripheral('victim', { localName: `${'a'.repeat(40)}b` });
    const handler = makeHandler(new FakeNoble([victim]));
    const startedAt = Date.now();
    const devices = await handler.scan({ vendor: 'trezor', match: { namePatterns: ['(a+)+$'] } });
    expect(devices).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    await handler.dispose();
  });

  test('a ledger scan keeps only Ledger-family services, narrowed by the renderer', async () => {
    const nanoX = ledgerPeripheral('nano-x');
    const stax = ledgerPeripheral('stax', ledgerGatt('6004'));
    const futureModel = ledgerPeripheral('future', ledgerGatt('a1b2'));
    const notifyOnly = new FakePeripheral('notify-only', {
      serviceUuids: [LEDGER_NANO_X.notifyUuid],
    });
    const namedOnly = new FakePeripheral('named-only', { localName: 'Ledger Nano X' });
    const heartRate = '0000180d-0000-1000-8000-00805f9b34fb';
    const monitor = new FakePeripheral('monitor', { serviceUuids: [heartRate] });
    const trezor = new FakePeripheral('trezor', {
      localName: 'Trezor Safe 7',
      serviceUuids: [TREZOR_BLE_UUIDS.service],
    });
    const handler = makeHandler(
      new FakeNoble([nanoX, stax, futureModel, notifyOnly, namedOnly, monitor, trezor])
    );
    expect((await handler.scan({ vendor: 'ledger' })).map(d => d.id).sort()).toEqual([
      'future',
      'nano-x',
      'stax',
    ]);
    // The renderer's list can only narrow: foreign uuids in it do not widen the result.
    const narrowed = await handler.scan({
      vendor: 'ledger',
      match: {
        serviceUuids: [
          LEDGER_NANO_X.serviceUuid.toUpperCase(),
          heartRate,
          TREZOR_BLE_UUIDS.service,
        ],
        namePatterns: ['.*'],
      },
    });
    expect(narrowed.map(d => d.id)).toEqual(['nano-x']);
    await handler.dispose();
  });

  test('getDevice exposes only registered vendor devices from the scan cache', async () => {
    const nanoX = ledgerPeripheral('nano-x');
    const speaker = new FakePeripheral('speaker', { localName: 'Speaker' });
    const handler = makeHandler(new FakeNoble([nanoX, speaker]));
    await handler.scan({ vendor: 'ledger' });
    expect(handler.getDevice('nano-x')?.id).toBe('nano-x');
    expect(handler.getDevice('speaker')).toBeNull();
    await handler.dispose();
  });

  const rejectedProfiles: Array<[string, any]> = [
    ['an unregistered vendor', { ...PADDED_PROFILE, vendor: 'heart-rate' }],
    ['a missing vendor', { ...PADDED_PROFILE, vendor: undefined }],
    ['a trezor vendor with Ledger GATT', { ...LEDGER_PROFILE, vendor: 'trezor' }],
    ['a ledger vendor with Trezor GATT', { ...PADDED_PROFILE, vendor: 'ledger' }],
    [
      'a trezor profile with a foreign write characteristic',
      { ...PADDED_PROFILE, writeUuid: '00002a37-0000-1000-8000-00805f9b34fb' },
    ],
    ['trezor raw framing', { ...PADDED_PROFILE, write: { mode: 'raw', maxLength: 255 } }],
    ['trezor without framing', { ...PADDED_PROFILE, write: undefined }],
    [
      'trezor padded chunkSize other than 244',
      { ...PADDED_PROFILE, write: { ...PADDED_PROFILE.write, chunkSize: 100 } },
    ],
    [
      'trezor chunk delay above 50ms',
      { ...PADDED_PROFILE, write: { ...PADDED_PROFILE.write, chunkDelayMs: 51 } },
    ],
    ['ledger raw without maxLength', { ...LEDGER_PROFILE, write: { mode: 'raw' } }],
    [
      'ledger raw maxLength above 255',
      { ...LEDGER_PROFILE, write: { mode: 'raw', maxLength: 256 } },
    ],
    [
      'ledger padded framing',
      { ...LEDGER_PROFILE, write: { mode: 'padded', chunkSize: 244, chunkDelayMs: 5 } },
    ],
    [
      'ledger characteristics from another model',
      { ...LEDGER_PROFILE, notifyUuid: ledgerGatt('6004').notifyUuid },
    ],
    [
      'ledger notify used as the write characteristic',
      { ...LEDGER_PROFILE, writeUuid: LEDGER_NANO_X.notifyUuid },
    ],
    [
      'a ledger write characteristic as the service',
      { ...LEDGER_PROFILE, serviceUuid: LEDGER_NANO_X.writeUuid },
    ],
  ];

  test.each(rejectedProfiles)('connect rejects %s before any native work', async (_, profile) => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const noble = Object.assign(new FakeNoble([peripheral]), { connectAsync: jest.fn() });
    const factory = jest.fn(() => noble);
    const handler = new NobleBleHandler({ nobleFactory: factory });
    await expect(handler.connect('id-1', profile)).rejects.toThrow(
      /Unsupported BLE vendor|not allowed|Invalid BLE GATT profile/
    );
    expect(factory).not.toHaveBeenCalled();
    expect(peripheral.connectAsync).not.toHaveBeenCalled();
    expect(noble.connectAsync).not.toHaveBeenCalled();
    await handler.dispose();
  });

  test.each([
    ['ledger write-with-response', LEDGER_NANO_X.writeUuid],
    ['ledger write-without-response', LEDGER_NANO_X.writeCmdUuid],
  ])('connect accepts the %s characteristic', async (_, writeUuid) => {
    const peripheral = ledgerPeripheral('ledger');
    peripheral.writeChar = new FakeCharacteristic(writeUuid);
    const handler = makeHandler(new FakeNoble([peripheral]));
    await handler.scan({ vendor: 'ledger' });
    await expect(
      handler.connect('ledger', {
        ...LEDGER_PROFILE,
        writeUuid: writeUuid.replace(/-/g, '').toUpperCase(),
      })
    ).resolves.toEqual({ id: 'ledger', name: 'Ledger fixture' });
    await handler.dispose();
  });

  test('a host can register its own vendor through initThirdPartyBleSupport', async () => {
    const serviceUuid = '0000fff0-0000-1000-8000-00805f9b34fb';
    const peripheral = new FakePeripheral('custom', { serviceUuids: [serviceUuid] });
    const ipcMain = new FakeIpcMain();
    const support = initThirdPartyBleSupport(
      { send: jest.fn() },
      {
        ipcMain,
        nobleFactory: () => new FakeNoble([peripheral]),
        vendors: {
          custom: {
            isServiceUuid: uuid => uuid === serviceUuid,
            acceptsConnect: options => options.serviceUuid === serviceUuid,
          },
        },
      }
    );
    const devices = (await ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.scan, {
      vendor: 'custom',
    })) as Array<{ id: string }>;
    expect(devices.map(d => d.id)).toEqual(['custom']);
    // Replacing the map drops the defaults.
    await expect(ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.scan, PADDED_VENDOR)).rejects.toThrow(
      'Unsupported BLE vendor'
    );
    await expect(
      ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.connect, 'custom', {
        ...PADDED_PROFILE,
        vendor: 'custom',
      })
    ).rejects.toThrow('not allowed for custom');
    await support.dispose();
  });
});

describe('initThirdPartyBleSupport', () => {
  test('registers all request/response IPC channels and forwards push events', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble([peripheral]);
    const ipcMain = new FakeIpcMain();
    const sent: Array<[string, unknown[]]> = [];
    const webContents = {
      send: (channel: string, ...args: unknown[]) => sent.push([channel, args]),
    };

    const handle = initThirdPartyBleSupport(webContents, {
      ipcMain,
      nobleFactory: () => noble,
    });

    for (const ch of [
      THIRD_PARTY_BLE_CHANNELS.scan,
      THIRD_PARTY_BLE_CHANNELS.stopScan,
      THIRD_PARTY_BLE_CHANNELS.connect,
      THIRD_PARTY_BLE_CHANNELS.disconnect,
      THIRD_PARTY_BLE_CHANNELS.write,
      THIRD_PARTY_BLE_CHANNELS.subscribe,
      THIRD_PARTY_BLE_CHANNELS.unsubscribe,
      THIRD_PARTY_BLE_CHANNELS.availability,
    ]) {
      expect(ipcMain.handlers.has(ch)).toBe(true);
    }

    // The IPC seam must forward the scope rather than silently cancelling globally.
    const cancel = jest.spyOn(NobleBleHandler.prototype, 'cancelPairing').mockResolvedValueOnce();
    await ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.cancelPairing, { vendor: 'trezor', id: 'id-1' });
    expect(cancel).toHaveBeenCalledWith({ vendor: 'trezor', id: 'id-1' });
    cancel.mockRestore();

    await ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.scan, { vendor: 'trezor', durationMs: 0 });
    await ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.connect, 'id-1', PADDED_PROFILE);
    await ipcMain.invoke(THIRD_PARTY_BLE_CHANNELS.subscribe, 'id-1');

    peripheral.notifyChar.emit('data', Buffer.from([0x01]), true);
    expect(sent).toContainEqual([THIRD_PARTY_BLE_CHANNELS.notification, ['id-1', '01']]);

    peripheral.emit('disconnect');
    expect(sent).toContainEqual([THIRD_PARTY_BLE_CHANNELS.disconnected, ['id-1']]);

    await handle.dispose();
    expect(ipcMain.handlers.size).toBe(0);
  });
});

describe('NobleBleHandler service UUID memory', () => {
  const LEDGER_SCAN = { vendor: 'ledger', match: { serviceUuids: [LEDGER_NANO_X.serviceUuid] } };

  afterEach(() => {
    jest.useRealTimers();
  });

  test('keeps a Ledger whose latest packet carried no service UUID', async () => {
    const ledger = ledgerPeripheral('ledger-1');
    const noble = new FakeNoble([ledger]);
    const handler = makeHandler(noble);
    expect((await handler.scan(LEDGER_SCAN)).map(device => device.id)).toEqual(['ledger-1']);

    // noble-win replaces the advertisement with each packet; a scan response has no UUIDs.
    ledger.advertisement.serviceUuids = [];
    noble.emit('discover', ledger);
    expect((await handler.scan(LEDGER_SCAN)).map(device => device.id)).toEqual(['ledger-1']);
    expect(handler.getDevice('ledger-1')).toMatchObject({ id: 'ledger-1' });
    await handler.stopScan();
  });

  test('forgets the remembered UUIDs once the device ages out', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    const ledger = ledgerPeripheral('ledger-1');
    const noble = new FakeNoble([ledger]);
    const handler = makeHandler(noble);
    expect((await handler.scan(LEDGER_SCAN)).map(device => device.id)).toEqual(['ledger-1']);

    jest.advanceTimersByTime(THIRD_PARTY_BLE_DEVICE_TTL_MS + 1);
    expect(await handler.scan(LEDGER_SCAN)).toEqual([]);
    ledger.advertisement.serviceUuids = [];
    noble.emit('discover', ledger);
    expect(await handler.scan(LEDGER_SCAN)).toEqual([]);
    await handler.stopScan();
  });
});

describe('NobleBleHandler connect release', () => {
  afterEach(() => jest.useRealTimers());

  // The scan window before a direct connect; matches THIRD_PARTY_BLE_SCAN_DURATION_MS.
  const SCAN_WINDOW_MS = 5000;

  test('cancels the pending native direct connect when the connect times out', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    let rejectConnect: (error: Error) => void = () => undefined;
    const connectAsync = jest.fn(
      () =>
        new Promise<NoblePeripheralLike>((_, reject) => {
          rejectConnect = reject;
        })
    );
    const native = Object.assign(new FakeNoble([]), {
      connectAsync,
      // noble.cancelConnect settles the pending connect with an error.
      cancelConnect: jest.fn(() => rejectConnect(new Error('connection canceled!'))),
    });
    const handler = makeHandler(native, { connectTimeoutMs: 6000 });
    const connecting = handler.connect('id-1', PADDED_PROFILE);
    const rejected = expect(connecting).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceNotFound,
      message: 'connect timed out after 6000ms',
      params: { phase: 'connect', timedOut: true, notAdvertising: true },
    });
    await settle();
    jest.advanceTimersByTime(SCAN_WINDOW_MS);
    await flush();
    await flush();
    expect(connectAsync).toHaveBeenCalledWith('id-1');
    expect(native.cancelConnect).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);
    await flush();
    await rejected;
    expect(native.cancelConnect).toHaveBeenCalledWith('id-1');
    await flush();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('cancels a peripheral connect still in flight when the connect times out', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    let rejectConnect: (error: Error) => void = () => undefined;
    const peripheral = Object.assign(new FakePeripheral('id-1', { localName: 'Trezor Safe 7' }), {
      cancelConnect: jest.fn(() => rejectConnect(new Error('connection canceled!'))),
    });
    peripheral.connectAsync.mockImplementation(
      () =>
        new Promise((_, reject) => {
          peripheral.state = 'connecting';
          rejectConnect = reject;
        })
    );
    const handler = makeHandler(new FakeNoble([peripheral]), { connectTimeoutMs: 1000 });
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    const connecting = handler.connect('id-1', PADDED_PROFILE);
    // The scan saw it, so the timeout does not claim it is silent.
    const rejected = expect(connecting).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceNotFound,
      params: { phase: 'connect', timedOut: true },
    });
    await settle();
    expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(700);
    await flush();
    await rejected;
    await expect(connecting).rejects.not.toHaveProperty('params.notAdvertising');
    expect(peripheral.cancelConnect).toHaveBeenCalledTimes(1);
    await handler.stopScan();
  });

  test('leaves a committed link up when a second connect to it times out', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const native = Object.assign(new FakeNoble([peripheral]), { cancelConnect: jest.fn() });
    const handler = makeHandler(native, { connectTimeoutMs: 1000 });
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    const first = handler.connect('id-1', PADDED_PROFILE);
    await settle();
    await first;

    // The second connect reuses the live link and stalls in service discovery.
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockImplementationOnce(
      () => new Promise(() => undefined)
    );
    const second = handler.connect('id-1', PADDED_PROFILE);
    const rejected = expect(second).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      params: { phase: 'connect', timedOut: true },
    });
    await settle();
    jest.advanceTimersByTime(700);
    await flush();
    await rejected;
    expect(native.cancelConnect).not.toHaveBeenCalled();
    expect(peripheral.disconnectAsync).not.toHaveBeenCalled();
    expect(peripheral.state).toBe('connected');
    await handler.stopScan();
  });

  test('tears down the link a direct connect opened when service discovery fails', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockRejectedValueOnce(
      new Error('Device is unreachable while discovering services')
    );
    const native = Object.assign(new FakeNoble([]), {
      // A direct connect hands the peripheral back already connected.
      connectAsync: jest.fn(async (): Promise<NoblePeripheralLike> => {
        peripheral.state = 'connected';
        return peripheral;
      }),
    });
    const handler = makeHandler(native);
    const connecting = handler.connect('id-1', PADDED_PROFILE);
    const rejected = expect(connecting).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      params: { phase: 'connect', gattUnreachable: true, msSinceLink: expect.any(Number) },
    });
    await settle();
    jest.advanceTimersByTime(SCAN_WINDOW_MS);
    await flush();
    await flush();
    await rejected;
    expect(peripheral.disconnectAsync).toHaveBeenCalledTimes(1);
    expect(peripheral.state).toBe('disconnected');
  });
});

describe('Trezor BLE process shutdown', () => {
  afterEach(() => jest.useRealTimers());

  test('awaits native cancellation and caller disconnect before stopping Noble', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
    let rejectConnect: (error: Error) => void = () => undefined;
    let finishDisconnect: () => void = () => undefined;
    const peripheral = Object.assign(new FakePeripheral('id-1', { localName: 'Trezor Safe 7' }), {
      cancelConnect: jest.fn(() => rejectConnect(new Error('connection canceled'))),
    });
    peripheral.connectAsync.mockImplementation(
      () =>
        new Promise((_, reject) => {
          peripheral.state = 'connecting';
          rejectConnect = reject;
        })
    );
    peripheral.disconnectAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          finishDisconnect = resolve;
        })
    );
    const native = Object.assign(new FakeNoble([peripheral]), { stop: jest.fn() });
    const handler = makeHandler(native);
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    const connecting = handler.connect(peripheral.id, PADDED_PROFILE);
    const rejected = expect(connecting).rejects.toThrow('shutting down');
    await settle();
    expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
    const disposing = handler.disposeForAppQuit();
    await flush();
    expect(peripheral.cancelConnect).toHaveBeenCalledTimes(1);
    expect(peripheral.disconnectAsync).toHaveBeenCalledTimes(1);
    expect(native.stop).not.toHaveBeenCalled();
    finishDisconnect();
    await disposing;
    await rejected;
    expect(native.stop).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(['peripheral', 'direct'])(
    'does not touch native after a timed-out %s connect',
    async route => {
      jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
      let finishConnect: () => void = () => undefined;
      const peripheral = Object.assign(new FakePeripheral('id-1', { localName: 'Trezor Safe 7' }), {
        cancelConnect: jest.fn(),
      });
      peripheral.connectAsync.mockImplementation(
        () =>
          new Promise(resolve => {
            peripheral.state = 'connecting';
            finishConnect = resolve;
          })
      );
      const connectAsync = jest.fn(
        () =>
          new Promise<NoblePeripheralLike>(resolve => {
            finishConnect = () => resolve(peripheral);
          })
      );
      const native = Object.assign(new FakeNoble(route === 'direct' ? [] : [peripheral]), {
        stop: jest.fn(),
        cancelConnect: jest.fn(),
        connectAsync,
      });
      const handler = makeHandler(native);
      await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
      const connecting = handler.connect(peripheral.id, PADDED_PROFILE);
      const rejected = expect(connecting).rejects.toThrow('shutting down');
      await settle();
      if (route === 'direct') {
        jest.advanceTimersByTime(5000);
        await flush();
      }
      expect(route === 'direct' ? connectAsync : peripheral.connectAsync).toHaveBeenCalledTimes(1);
      const disposing = handler.disposeForAppQuit();
      await flush();
      expect(
        route === 'direct' ? native.cancelConnect : peripheral.cancelConnect
      ).toHaveBeenCalledTimes(1);
      expect(native.stop).not.toHaveBeenCalled();
      jest.advanceTimersByTime(3500);
      await disposing;
      const disconnects = peripheral.disconnectAsync.mock.calls.length;
      peripheral.state = 'connected';
      finishConnect();
      await flush();
      await rejected;
      expect(peripheral.disconnectAsync).toHaveBeenCalledTimes(disconnects);
      expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).not.toHaveBeenCalled();
      expect(native.stop).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  test('does not create Noble on an unused handler and rejects reuse after dispose', async () => {
    const factory = jest.fn(() => new FakeNoble());
    const handler = new NobleBleHandler({ nobleFactory: factory });
    await handler.disposeForAppQuit();
    expect(factory).not.toHaveBeenCalled();
    await expect(handler.scan(PADDED_VENDOR)).rejects.toThrow('shutting down');
  });

  test('keeps native alive on renderer disposal and releases every recovered instance on quit', async () => {
    const original = Object.assign(new FakeNoble(), { stop: jest.fn() });
    const recovered = Object.assign(new FakeNoble(), { stop: jest.fn() });
    const factory = jest.fn().mockReturnValueOnce(original).mockReturnValue(recovered);
    const handler = new NobleBleHandler({ nobleFactory: factory });
    await handler.init();
    original.state = 'unsupported';
    original.startScanningAsync.mockRejectedValueOnce(new Error('adapter unavailable'));
    await handler.scan(PADDED_VENDOR);
    expect(factory).toHaveBeenCalledTimes(2);
    await handler.dispose();
    expect(original.stop).not.toHaveBeenCalled();
    expect(recovered.stop).not.toHaveBeenCalled();
    await handler.disposeForAppQuit();
    await handler.disposeForAppQuit();
    expect(original.stop).toHaveBeenCalledTimes(1);
    expect(recovered.stop).toHaveBeenCalledTimes(1);
    expect(original.listenerCount('discover')).toBe(0);
    expect(recovered.listenerCount('discover')).toBe(0);
  });

  test.each([
    ['poweredOn', true],
    ['poweredOff', false],
  ])(
    'answers an availability check on a cold noble with its first reported state (%s)',
    async (reported, available) => {
      jest.useFakeTimers({ doNotFake: ['performance'] });
      const native = Object.assign(new FakeNoble(), { state: 'unknown' });
      const handler = makeHandler(native);
      const checking = handler.checkAvailability();
      await Promise.resolve();
      native.state = reported;
      native.emit('stateChange', reported);

      await expect(checking).resolves.toMatchObject({ available, state: reported });
      expect(native.listenerCount('stateChange')).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  test('gives up waiting for a silent cold noble and reports it unavailable', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = Object.assign(new FakeNoble(), { state: 'unknown' });
    const handler = makeHandler(native);
    const checking = handler.checkAvailability();
    await Promise.resolve();
    jest.advanceTimersByTime(3_000);

    await expect(checking).resolves.toMatchObject({ available: false, state: 'unknown' });
    expect(native.listenerCount('stateChange')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each([
    ['poweredOff', 'bluetoothTurnedOff'],
    ['unsupported', undefined],
    ['unauthorized', 'permissionDenied'],
  ])('fails at once while Bluetooth is %s', async (state, permissionDeniedReason) => {
    const handler = makeHandler(Object.assign(new FakeNoble(), { state }));
    await expect(handler.scan(PADDED_VENDOR)).rejects.toMatchObject({
      code:
        state === 'unsupported'
          ? HardwareErrorCode.TransportNotAvailable
          : HardwareErrorCode.DevicePermissionDenied,
      params: {
        ...(permissionDeniedReason ? { permissionDeniedReason } : {}),
        bluetoothState: state,
      },
    });
  });

  test('fails init as soon as a cold noble reports Bluetooth off', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = Object.assign(new FakeNoble(), { state: 'unknown' });
    const handler = makeHandler(native);
    const initializing = handler.init();
    const rejected = expect(initializing).rejects.toMatchObject({
      code: HardwareErrorCode.DevicePermissionDenied,
      params: { permissionDeniedReason: 'bluetoothTurnedOff' },
    });
    await Promise.resolve();
    native.emit('stateChange', 'poweredOff');
    await rejected;
    expect(native.listenerCount('stateChange')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('reports a noble that never powers on as unavailable', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = Object.assign(new FakeNoble(), { state: 'unknown' });
    const handler = makeHandler(native);
    const initializing = handler.init();
    const rejected = expect(initializing).rejects.toMatchObject({
      code: HardwareErrorCode.DevicePermissionDenied,
      params: { bluetoothState: 'unknown' },
    });
    await Promise.resolve();
    jest.advanceTimersByTime(10_000);
    await rejected;
    expect(native.listenerCount('stateChange')).toBe(0);
  });

  test('cancels power-on waits without leaving a timer or listener', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = Object.assign(new FakeNoble(), { state: 'unknown', stop: jest.fn() });
    const handler = makeHandler(native);
    const initializing = handler.init();
    const rejected = expect(initializing).rejects.toThrow('shutting down');
    await handler.disposeForAppQuit();
    await rejected;
    expect(native.stop).toHaveBeenCalledTimes(1);
    expect(native.listenerCount('stateChange')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('does not recover or rearm scanning after a late scan failure during shutdown', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = new FakeNoble();
    let rejectScan: (error: Error) => void = () => undefined;
    native.startScanningAsync.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectScan = reject;
        })
    );
    const factory = jest.fn(() => native);
    const handler = new NobleBleHandler({ nobleFactory: factory });
    await handler.init();
    const scanning = handler.scan(PADDED_VENDOR);
    const rejected = expect(scanning).rejects.toThrow('shutting down');
    await Promise.resolve();
    await handler.disposeForAppQuit();
    native.state = 'unsupported';
    rejectScan(new Error('late failure'));
    await rejected;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('bounds a missing native stop-scan callback and lets the host release shared native', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const native = Object.assign(new FakeNoble(), { stop: jest.fn() });
    const ipcMain = new FakeIpcMain();
    const support = initThirdPartyBleSupport(
      { send: jest.fn() },
      { nobleFactory: () => native, ipcMain }
    );
    await support.handler.checkAvailability();
    native.stopScanningAsync.mockImplementation(() => new Promise(() => undefined));
    const releaseNoble = jest.fn();
    const disposing = support.disposeForAppQuit(releaseNoble);
    expect(ipcMain.handlers.size).toBe(0);
    jest.advanceTimersByTime(3500);
    await disposing;
    expect(releaseNoble).toHaveBeenCalledWith(native);
    expect(native.stop).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('reconnect scan ownership', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('a reconnect finishing leaves another vendor discovery running', async () => {
    const peripheral = new FakePeripheral('reconnecting', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble();
    const handler = makeHandler(noble);
    try {
      const connection = handler.connect(peripheral.id, PADDED_PROFILE);
      await settle();
      await handler.scan({ vendor: 'ledger' });
      noble.emit('discover', peripheral);
      await connection;
      expect(noble.scanning).toBe(true);
      expect(noble.startScanningAsync).toHaveBeenCalledTimes(1);
      await handler.scan({ vendor: 'ledger' });
      expect(noble.scanning).toBe(true);
    } finally {
      await handler.dispose();
    }
  });

  test('a picker scan still owned after a connect stops once it goes idle', async () => {
    const picked = new FakePeripheral('picked', { localName: 'Trezor Safe 7' });
    const later = new FakePeripheral('later', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble();
    const handler = makeHandler(noble);
    try {
      await handler.scan(PADDED_VENDOR);
      noble.emit('discover', picked);
      // The picker connects its pick without releasing its scan.
      const first = handler.connect(picked.id, PADDED_PROFILE);
      await settle();
      await first;
      // A later connect to an uncached id scans for it; another owner keeps the radio on.
      const second = handler.connect(later.id, PADDED_PROFILE);
      await settle();
      noble.emit('discover', later);
      await second;
      jest.advanceTimersByTime(THIRD_PARTY_BLE_SCAN_IDLE_STOP_MS);
      await flush();
      expect(noble.scanning).toBe(false);
    } finally {
      await handler.dispose();
    }
  });

  test('cancel then reopen discovery cannot be stopped by the old scan timeout', async () => {
    const noble = Object.assign(new FakeNoble(), { connectAsync: jest.fn() });
    const handler = makeHandler(noble);
    try {
      const connection = handler.connect('offline', PADDED_PROFILE);
      const rejected = expect(connection).rejects.toThrow('connect cancelled');
      await settle();
      await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor, id: 'offline' });
      await rejected;
      await handler.scan(PADDED_VENDOR);
      jest.advanceTimersByTime(5200);
      await flush();
      await handler.scan(PADDED_VENDOR);
      expect(noble.scanning).toBe(true);
      expect(noble.connectAsync).not.toHaveBeenCalled();
      expect(noble.listenerCount('discover')).toBe(1);
    } finally {
      await handler.dispose();
    }
  });

  test('a cancelled reconnect cannot start discovery after its settle delay', async () => {
    const noble = Object.assign(new FakeNoble(), { connectAsync: jest.fn() });
    const handler = makeHandler(noble);
    try {
      const connection = handler.connect('offline', PADDED_PROFILE);
      const rejected = expect(connection).rejects.toMatchObject({
        code: HardwareErrorCode.BlePairingCancelled,
        message: 'connect cancelled: offline',
      });
      await flush();
      await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor, id: 'offline' });
      await rejected;
      jest.advanceTimersByTime(300);
      await flush();
      expect(noble.startScanningAsync).not.toHaveBeenCalled();
      expect(noble.connectAsync).not.toHaveBeenCalled();
    } finally {
      await handler.dispose();
    }
  });

  test('targeted cancellation leaves another reconnect scan active', async () => {
    const second = new FakePeripheral('second', { localName: 'Trezor Safe 7' });
    const noble = new FakeNoble();
    const handler = makeHandler(noble);
    try {
      const firstConnection = handler.connect('first', PADDED_PROFILE);
      const rejected = expect(firstConnection).rejects.toThrow('connect cancelled');
      const secondConnection = handler.connect(second.id, PADDED_PROFILE);
      await settle();
      await handler.cancelPairing({ vendor: PADDED_VENDOR.vendor, id: 'first' });
      await rejected;
      expect(noble.scanning).toBe(true);
      noble.emit('discover', second);
      await secondConnection;
      expect(noble.scanning).toBe(false);
      expect(noble.listenerCount('discover')).toBe(1);
    } finally {
      await handler.dispose();
    }
  });

  test('new discovery waits for an outstanding native stop to complete', async () => {
    const noble = new FakeNoble();
    let finishStop!: () => void;
    noble.stopScanningAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishStop = () => {
            noble.scanning = false;
            resolve();
          };
        })
    );
    const handler = makeHandler(noble);
    try {
      await handler.scan(PADDED_VENDOR);
      const stopped = handler.stopScan(PADDED_VENDOR.vendor);
      await flush();
      const restarted = handler.scan({ vendor: 'ledger' });
      await flush();
      expect(noble.startScanningAsync).toHaveBeenCalledTimes(1);
      finishStop();
      await stopped;
      await restarted;
      expect(noble.startScanningAsync).toHaveBeenCalledTimes(2);
      expect(noble.scanning).toBe(true);
    } finally {
      await handler.dispose();
    }
  });
});

describe('native link loss', () => {
  const nativeError = (code: number, description: string) =>
    Object.assign(new Error(`CBErrorDomain:${code} ${description}`), {
      nativeErrorDomain: 'CBErrorDomain',
      nativeErrorCode: code,
    });
  const peerRemovedPairing = () => nativeError(14, 'Peer removed pairing information');

  // noble leaves the operation pending; only the peripheral's disconnect event reports the drop.
  const dropLinkDuring = (peripheral: FakePeripheral, reason?: unknown) => () => {
    setImmediate(() => peripheral.emit('disconnect', reason));
    return new Promise<never>(() => undefined);
  };

  async function scannedHandler(peripheral: FakePeripheral, connectTimeoutMs = 60_000) {
    const handler = makeHandler(new FakeNoble([peripheral]), { connectTimeoutMs });
    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    return handler;
  }

  test('a pairing the device removed fails discovery at once as BleBondInvalid', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockImplementationOnce(
      dropLinkDuring(peripheral, peerRemovedPairing())
    );
    const handler = await scannedHandler(peripheral);
    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toMatchObject({
      code: HardwareErrorCode.BleBondInvalid,
      params: { phase: 'connect', nativeErrorDomain: 'CBErrorDomain', nativeErrorCode: 14 },
    });
    expect(peripheral.listenerCount('disconnect')).toBe(0);
  });

  test('another native drop reason fails discovery at once as DeviceDisconnected', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const timedOut = nativeError(6, 'The connection has timed out unexpectedly.');
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockImplementationOnce(
      dropLinkDuring(peripheral, timedOut)
    );
    const handler = await scannedHandler(peripheral);
    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      params: { phase: 'connect', nativeErrorDomain: 'CBErrorDomain', nativeErrorCode: 6 },
    });
  });

  test('a discovery failure other than unreachable carries no reachability fact', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockRejectedValueOnce(
      new Error('Device is busy')
    );
    const handler = await scannedHandler(peripheral);
    const error = await handler.connect('id-1', PADDED_PROFILE).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: HardwareErrorCode.BleConnectFailed });
    expect(error).not.toHaveProperty('params.gattUnreachable');
  });

  test('a connect CoreBluetooth fails for another reason maps to BleConnectFailed', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.connectAsync.mockRejectedValueOnce(nativeError(10, 'Connection failed'));
    const handler = await scannedHandler(peripheral);
    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      params: { phase: 'connect', nativeErrorCode: 10 },
    });
  });

  test('a drop without a native reason (noble-win) still waits for the connect timeout', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockImplementationOnce(
      dropLinkDuring(peripheral, 'unknown')
    );
    const handler = await scannedHandler(peripheral, 800);
    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      params: { phase: 'connect', timedOut: true },
    });
  });

  test('a connect CoreBluetooth fails for a removed pairing maps to BleBondInvalid', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    peripheral.connectAsync.mockRejectedValueOnce(peerRemovedPairing());
    const handler = await scannedHandler(peripheral);
    await expect(handler.connect('id-1', PADDED_PROFILE)).rejects.toMatchObject({
      code: HardwareErrorCode.BleBondInvalid,
      params: { phase: 'connect', nativeErrorCode: 14 },
    });
  });

  test('a pairing the device removed fails subscribe at once as BleBondInvalid', async () => {
    const { peripheral, handler } = await connectedHandler();
    peripheral.notifyChar.subscribeAsync.mockImplementationOnce(
      dropLinkDuring(peripheral, peerRemovedPairing())
    );
    await expect(handler.subscribe('id-1')).rejects.toMatchObject({
      code: HardwareErrorCode.BleBondInvalid,
      params: { phase: 'subscribe', nativeErrorCode: 14 },
    });
  });

  test('a generic Windows subscribe error on a live link does not invalidate the bond', async () => {
    const { peripheral, handler } = await connectedHandler();
    peripheral.notifyChar.subscribeAsync.mockRejectedValueOnce(new Error('status: 3'));
    await expect(handler.subscribe('id-1')).rejects.toMatchObject({
      code: HardwareErrorCode.BleConnectFailed,
      params: { phase: 'subscribe' },
    });
    expect(peripheral.listenerCount('disconnect')).toBe(0);
    await expect(handler.subscribe('id-1')).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
    });
  });

  test('Windows status 3 after the link dropped is a disconnect, not a refused bond', async () => {
    const { peripheral, handler } = await connectedHandler();
    peripheral.notifyChar.subscribeAsync.mockImplementationOnce(async () => {
      peripheral.state = 'disconnected';
      throw new Error('status: 3');
    });
    await expect(handler.subscribe('id-1')).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      params: { phase: 'subscribe' },
    });
  });

  test('a pairing CoreBluetooth could not complete fails subscribe as BlePairingTimeout', async () => {
    const { peripheral, handler } = await connectedHandler();
    peripheral.notifyChar.subscribeAsync.mockRejectedValueOnce(
      Object.assign(new Error('CBATTErrorDomain:15 Encryption is insufficient.'), {
        nativeErrorDomain: 'CBATTErrorDomain',
        nativeErrorCode: 15,
      })
    );
    await expect(handler.subscribe('id-1')).rejects.toMatchObject({
      code: HardwareErrorCode.BlePairingTimeout,
      params: { phase: 'subscribe', nativeErrorCode: 15 },
    });
  });

  describe('subscribe timeout', () => {
    afterEach(() => jest.useRealTimers());

    async function linkedHandler() {
      const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
      const handler = makeHandler(new FakeNoble([peripheral]), { subscribeTimeoutMs: 1000 });
      await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
      await handler.connect('id-1', PADDED_PROFILE);
      jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
      return { peripheral, handler };
    }

    test('retires a timed-out subscription so concurrent and later callers cannot see false success', async () => {
      const { peripheral, handler } = await linkedHandler();
      peripheral.notifyChar.subscribeAsync.mockReturnValueOnce(new Promise(() => undefined));
      const subscribing = expect(handler.subscribe('id-1')).rejects.toMatchObject({
        code: HardwareErrorCode.BleConnectFailed,
        message: 'subscribe timed out after 1000ms',
        params: { phase: 'subscribe' },
      });
      const concurrent = expect(handler.subscribe('id-1')).rejects.toMatchObject({
        code: HardwareErrorCode.BleConnectFailed,
      });
      await flush();
      jest.advanceTimersByTime(1000);
      await subscribing;
      await concurrent;
      await expect(handler.subscribe('id-1')).rejects.toMatchObject({
        code: HardwareErrorCode.DeviceDisconnected,
      });
      expect(peripheral.notifyChar.subscribeAsync).toHaveBeenCalledTimes(1);
      expect(peripheral.notifyChar.listenerCount('data')).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    test('ends the wait at dispose without leaving a timer', async () => {
      const { peripheral, handler } = await linkedHandler();
      peripheral.notifyChar.subscribeAsync.mockReturnValueOnce(new Promise(() => undefined));
      const subscribing = expect(handler.subscribe('id-1')).rejects.toThrow('shutting down');
      await flush();
      const disposing = handler.dispose();
      await subscribing;
      await disposing;
      expect(jest.getTimerCount()).toBe(0);
    });

    test('clears the timer once the subscribe is answered', async () => {
      const { handler } = await linkedHandler();
      await handler.subscribe('id-1');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  test('a failed GATT write is a lost link', async () => {
    const { peripheral, handler } = await connectedHandler();
    peripheral.writeChar.writeAsync.mockRejectedValueOnce(new Error('Unreachable'));
    await expect(handler.write('id-1', '00')).rejects.toMatchObject({
      code: HardwareErrorCode.DeviceDisconnected,
      params: { phase: 'write' },
    });
  });

  test('overlapping same-ID connect abandons the older attempt and preserves notifications on the replacement', async () => {
    const peripheral = new FakePeripheral('id-1', { localName: 'Trezor Safe 7' });
    const handler = makeHandler(new FakeNoble([peripheral]));
    const received: Array<{ id: string; hex: string }> = [];
    const disconnected = jest.fn();
    handler.setNotificationListener((id, hex) => received.push({ id, hex }));
    handler.setDisconnectedListener(disconnected);

    await handler.scan({ ...PADDED_VENDOR, durationMs: 0 });
    await handler.connect('id-1', PADDED_PROFILE);
    await handler.subscribe('id-1');
    expect(peripheral.notifyChar.listenerCount('data')).toBe(1);
    expect(peripheral.listenerCount('disconnect')).toBe(1);

    let releaseFirstDiscovery!: () => void;
    peripheral.discoverSomeServicesAndCharacteristicsAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseFirstDiscovery = () =>
              resolve({ characteristics: [peripheral.writeChar, peripheral.notifyChar] });
          })
      )
      .mockResolvedValueOnce({ characteristics: [peripheral.writeChar, peripheral.notifyChar] });

    const first = handler.connect('id-1', PADDED_PROFILE);
    // Let first connect reach service discovery before starting the replacement connect.
    await new Promise(resolve => setTimeout(resolve, 350));
    const second = handler.connect('id-1', PADDED_PROFILE);

    await expect(first).rejects.toMatchObject({ code: HardwareErrorCode.DeviceDisconnected });
    await expect(second).resolves.toEqual({ id: 'id-1', name: 'Trezor Safe 7' });
    releaseFirstDiscovery();
    await flush();

    // Previous handlers were removed before replacing the entry; resubscribing yields 1 live listener.
    expect(peripheral.notifyChar.listenerCount('data')).toBe(0);
    expect(peripheral.listenerCount('disconnect')).toBe(1);
    await handler.subscribe('id-1');
    expect(peripheral.notifyChar.listenerCount('data')).toBe(1);
    peripheral.notifyChar.emit('data', Buffer.from([0xaa, 0xbb]), true);
    expect(received).toEqual([{ id: 'id-1', hex: 'aabb' }]);
    expect(peripheral.disconnectAsync).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
  });
});

describe('third-party BLE IPC errors', () => {
  test('a wrapped handler resolves a throw as an envelope the renderer can restore', async () => {
    const ipcMain = new FakeIpcMain();
    const wrapped = withThirdPartyBleIpcErrors(ipcMain);
    wrapped.handle('ok', async () => ({ id: 'id-1' }));
    const thrown = createHwkError({
      code: HardwareErrorCode.BleBondInvalid,
      message: 'The device removed its Bluetooth pairing',
      params: { phase: 'subscribe', nativeErrorDomain: 'CBErrorDomain', nativeErrorCode: 14 },
    });
    wrapped.handle('fails', async () => {
      throw thrown;
    });

    const ok = await ipcMain.invoke('ok');
    expect(ok).toEqual({ id: 'id-1' });
    expect(isThirdPartyBleIpcErrorResponse(ok)).toBe(false);

    const response = await ipcMain.invoke('fails');
    if (!isThirdPartyBleIpcErrorResponse(response))
      throw new Error('expected an IPC error envelope');
    // What the preload rejects with, restored the way the renderer transports restore it.
    const restored = await rehydrateElectronBleErrors({
      fails: async () => Promise.reject(structuredClone(response.error)),
    })
      .fails()
      .catch((error: unknown) => error);
    expect(restored).toEqual(thrown);
    expect(restored).toMatchObject({ code: thrown.code, params: thrown.params });

    wrapped.removeHandler('ok');
    expect(ipcMain.handlers.has('ok')).toBe(false);
  });

  test('the envelope survives structured clone even when the error carries a function', () => {
    const error = Object.assign(new Error('boom'), { params: { retry: { run: () => undefined } } });
    const response = createThirdPartyBleIpcErrorResponse(error);
    expect(structuredClone(response)).toEqual(response);
    expect(response.error).toEqual({ message: 'boom', params: { retry: {} } });
  });

  test('the envelope carries only the message, our code and params', () => {
    const error = Object.assign(
      createHwkError({
        code: HardwareErrorCode.DeviceNotFound,
        message: 'connect timed out after 31000ms',
        params: { phase: 'connect', notAdvertising: true },
      }),
      { _tag: 'SomeTag', statusCode: 0x6985 }
    );
    expect(createThirdPartyBleIpcErrorResponse(error).error).toEqual({
      message: 'connect timed out after 31000ms',
      code: HardwareErrorCode.DeviceNotFound,
      params: { phase: 'connect', notAdvertising: true },
    });
  });

  test('the envelope drops a code that is not a HardwareErrorCode', () => {
    const error = Object.assign(new Error('only allowed from the main window'), { code: -99999 });
    expect(createThirdPartyBleIpcErrorResponse(error).error).toEqual({
      message: 'only allowed from the main window',
    });
  });

  test.each([
    undefined,
    null,
    [],
    { id: 'id-1' },
    { type: 'ThirdPartyBleIpcError', success: true },
  ])('treats %p as a success value', value => {
    expect(isThirdPartyBleIpcErrorResponse(value)).toBe(false);
  });
});
