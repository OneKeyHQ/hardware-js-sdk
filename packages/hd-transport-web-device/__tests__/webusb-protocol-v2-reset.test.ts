import transport, { PROTOCOL_V2_CHANNEL_USB, ProtocolV2 } from '@onekeyfe/hd-transport';

import WebUsbTransport from '../src/webusb';

const schema = {
  nested: {
    Ping: { fields: { message: { type: 'string', id: 1 } } },
    Cancel: { fields: {} },
    Success: { fields: { message: { type: 'string', id: 1 } } },
    MessageType: {
      values: {
        MessageType_Cancel: 20,
        MessageType_Ping: 60206,
        MessageType_Success: 60207,
      },
    },
  },
};

const PATH = 'pro2-webusb';
const V2 = { path: PATH, expectedProtocol: 'V2' as const };

/** A USB-level Pro2 that answers every frame, so the real link code runs on top. */
function createPro2(schemas: Parameters<typeof ProtocolV2.encodeFrame>[0]) {
  const responses: Uint8Array[] = [];
  let pendingRead:
    | { resolve: (result: unknown) => void; reject: (error: Error) => void }
    | undefined;
  let sequence = 0;
  const toResult = (bytes: Uint8Array) => ({
    status: 'ok',
    data: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
  const device = {
    vendorId: 0x1209,
    productId: 0x4f4c,
    serialNumber: PATH,
    opened: false,
    silent: false,
    configuration: { configurationValue: 1 } as { configurationValue: number } | undefined,
    configurations: [],
    open: jest.fn(() => {
      device.opened = true;
      return Promise.resolve();
    }),
    close: jest.fn(() => {
      device.opened = false;
      pendingRead?.reject(new Error('The transfer was cancelled.'));
      pendingRead = undefined;
      return Promise.resolve();
    }),
    reset: jest.fn(() => {
      device.silent = false;
      responses.length = 0;
      return Promise.resolve();
    }),
    selectConfiguration: jest.fn().mockResolvedValue(undefined),
    claimInterface: jest.fn().mockResolvedValue(undefined),
    releaseInterface: jest.fn().mockResolvedValue(undefined),
    clearHalt: jest.fn().mockResolvedValue(undefined),
    transferOut: jest.fn((_endpoint: number, data: ArrayBuffer) => {
      if (!device.silent) {
        sequence = (sequence % 255) + 1;
        const response = ProtocolV2.encodeFrame(
          schemas,
          'Success',
          { message: `response ${sequence}` },
          { router: PROTOCOL_V2_CHANNEL_USB, seq: sequence }
        );
        if (pendingRead) {
          pendingRead.resolve(toResult(response));
          pendingRead = undefined;
        } else {
          responses.push(response);
        }
      }
      return Promise.resolve({ status: 'ok', bytesWritten: data.byteLength });
    }),
    transferIn: jest.fn(() => {
      const response = responses.shift();
      if (response) return Promise.resolve(toResult(response));
      return new Promise((resolve, reject) => {
        pendingRead = { resolve, reject };
      });
    }),
  };
  return device;
}

function createTransport() {
  const webusb = new WebUsbTransport();
  webusb.Log = { debug: jest.fn(), error: jest.fn() };
  webusb.messages = transport.parseConfigure(schema);
  webusb.messagesV2 = transport.parseConfigure(schema);
  const schemas = { protocolV1: webusb.messages, protocolV2: webusb.messagesV2 };
  const attach = (next: ReturnType<typeof createPro2>) => {
    webusb.deviceList = [{ path: PATH, device: next as unknown as USBDevice, commType: 'webusb' }];
  };
  const device = createPro2(schemas);
  attach(device);
  jest.spyOn(webusb, 'getConnectedDevices').mockResolvedValue([]);
  return { webusb, device, schemas, attach };
}

describe('WebUsbTransport Protocol V2 port reset', () => {
  test.each([
    ['expected V2', V2],
    ['forced detection', { path: PATH, forceProtocolDetection: true }],
  ])('resets once, then not again after clean releases: %s', async (_name, input) => {
    const { webusb, device } = createTransport();
    await webusb.acquire(input);
    expect(device.reset).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 3; i += 1) {
      await expect(webusb.call(PATH, 'Ping', {})).resolves.toMatchObject({ type: 'Success' });
      await webusb.release(PATH);
      await webusb.acquire(input);
    }

    expect(device.reset).toHaveBeenCalledTimes(1);
    expect(device.selectConfiguration).toHaveBeenCalledTimes(1);
    expect(device.open).toHaveBeenCalledTimes(4);
    expect(device.claimInterface).toHaveBeenCalledTimes(4);
    expect(webusb.getProtocolType(PATH)).toBe('V2');
  });

  test('selects the configuration when a clean reconnect finds none active', async () => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    await webusb.release(PATH);
    device.configuration = undefined;

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(1);
    expect(device.selectConfiguration).toHaveBeenCalledTimes(2);
  });

  test('resets after the previous link failed', async () => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    device.silent = true;
    await expect(webusb.call(PATH, 'Ping', {}, { timeoutMs: 10 })).rejects.toThrow('timeout');
    await webusb.release(PATH);
    device.silent = false;

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
  });

  test('resets when the previous session was released during a call', async () => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    device.silent = true;
    const writes = device.transferOut.mock.calls.length;
    const call = webusb.call(PATH, 'Ping', {});
    const rejected = expect(call).rejects.toThrow('WebUSB transport released');
    while (device.transferOut.mock.calls.length === writes) await Promise.resolve();
    await webusb.release(PATH);
    await rejected;
    device.silent = false;

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['flow control', (webusb: WebUsbTransport) => webusb.post(PATH, 'Cancel', {})],
    [
      'a write-only call',
      (webusb: WebUsbTransport) =>
        webusb.call(PATH, 'Ping', {}, { returnAfterWrite: true, expectedTypes: ['Success'] }),
    ],
  ])('resets when %s left a response unread', async (_name, send) => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    await send(webusb);
    await webusb.release(PATH);

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
    // The next session ends cleanly again, so it goes back to skipping the reset.
    await webusb.release(PATH);
    await webusb.acquire(V2);
    expect(device.reset).toHaveBeenCalledTimes(2);
  });

  test.each(['before', 'during', 'after'])('resets after a disconnect %s release', async when => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    if (when === 'before') webusb.markProtocolStale(PATH);
    if (when === 'during') {
      device.releaseInterface.mockImplementationOnce(() => {
        webusb.markProtocolStale(PATH);
        return Promise.resolve();
      });
    }
    await webusb.release(PATH);
    if (when === 'after') webusb.markProtocolStale(PATH);

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
  });

  test('resets a re-enumerated device even without a disconnect event', async () => {
    const { webusb, schemas, attach } = createTransport();
    await webusb.acquire(V2);
    await webusb.release(PATH);
    const replacement = createPro2(schemas);
    attach(replacement);

    await webusb.acquire(V2);

    expect(replacement.reset).toHaveBeenCalledTimes(1);
  });

  test('resets on the next acquire after a clean reconnect failed', async () => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    await webusb.release(PATH);
    device.claimInterface.mockRejectedValueOnce(new Error('interface is busy'));
    await expect(webusb.acquire(V2)).rejects.toThrow('interface is busy');
    expect(device.reset).toHaveBeenCalledTimes(1);

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
  });

  test('recovers with a reset when a clean reconnect gets no answer', async () => {
    const { webusb, device } = createTransport();
    await webusb.acquire(V2);
    await webusb.release(PATH);
    device.silent = true;

    await webusb.acquire(V2);

    expect(device.reset).toHaveBeenCalledTimes(2);
    await expect(webusb.call(PATH, 'Ping', {})).resolves.toMatchObject({ type: 'Success' });
  });

  test.each([
    ['expected V1', { path: PATH, expectedProtocol: 'V1' as const }],
    ['forced detection', { path: PATH, protocolHint: 'V1' as const, forceProtocolDetection: true }],
  ])('keeps resetting Protocol V1 devices on every acquire: %s', async (_name, input) => {
    const { webusb, device } = createTransport();
    const internals = webusb as unknown as { probeProtocolV1: () => Promise<boolean> };
    jest.spyOn(internals, 'probeProtocolV1').mockResolvedValue(true);

    for (let i = 0; i < 3; i += 1) {
      await webusb.acquire(input);
      await webusb.release(PATH);
    }

    expect(device.reset).toHaveBeenCalledTimes(3);
  });
});
