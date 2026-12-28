import { EDeviceType } from '@onekeyfe/hd-shared';
import transport from '@onekeyfe/hd-transport';

import EVMSignPQPayment from '../src/api/evm/EVMSignPQPayment';
import { DataManager } from '../src/data-manager';
import schema from '../src/data/messages/messages-protocol-v2.json';
import { getLogBlockLabel } from '../src/events';

import type { Device } from '../src/device/Device';
import type * as protobuf from 'protobufjs/light';

jest.mock('../src/data/config', () => ({
  getSDKVersion: () => '1.0.0',
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const native = `0x${'00'.repeat(20)}`;
const token = '0x03861b4891577b184fd1595aba05f5ba92fd6ffb';
const payment = {
  method: 'evmSignPQPayment',
  deviceId: 'test',
  chainId: 11155111,
  verifyingContract: '0x2B2570E5e802c19F62dA053D29f26DC7D1E5aa0D',
  asset: native,
  recipient: `0x${'22'.repeat(20)}`,
  amount: '1000000',
  deadline: 1900000000,
};

function setup(asset = native) {
  const op = new EVMSignPQPayment({ payload: { ...payment, asset } });
  op.init();
  const replies: Record<string, unknown>[] = [];
  for (const [kind, total] of [
    [1, 40],
    [2, 6772],
  ]) {
    const header = { kind, session_id: 'ab'.repeat(16) };
    for (let offset = 0; offset < total; offset += 1024) {
      replies.push({
        ...header,
        total,
        offset,
        payload: (kind === 1 ? '12' : '56').repeat(Math.min(1024, total - offset)),
      });
    }
    replies.push({ ...header, algorithm: 'leanSPHINCS:160-v1' });
  }
  const typedCall = jest.fn((_name: string, type: string, _params: Record<string, unknown>) =>
    Promise.resolve({
      type,
      message: replies.shift(),
    })
  );
  const device = {
    isProtocolV2: () => true,
    getCurrentDeviceType: () => EDeviceType.Pro2,
    commands: { typedCall },
  };
  op.device = device as unknown as Device;
  return { op, device, replies, typedCall };
}

beforeEach(() => {
  jest.spyOn(DataManager, 'getSettings').mockReturnValue('desktop-webusb');
});
afterEach(() => jest.restoreAllMocks());

test('wire numbers and the non-empty key request match the USB firmware', () => {
  const messages = transport.parseConfigure(schema as protobuf.INamespace);
  const { Message } = transport.createMessageFromName(messages, 'PQGetPublicKeyOneKey');
  expect(transport.encodeProtobuf(Message, { padding: 0 }).toHex()).toBe('0800');
  expect(schema.nested.MessageType.values).toMatchObject({
    MessageType_PQGetPublicKeyOneKey: 20140,
    MessageType_PQSignDigestOneKey: 20141,
    MessageType_PQChunkOneKey: 20142,
    MessageType_PQChunkAckOneKey: 20143,
    MessageType_PQDoneOneKey: 20144,
  });
  expect(getLogBlockLabel(payment)).toBe(payment.method);
});

test.each([
  [native, 'f90bc7bf96ff2ca5bed0bef4c417a780c589d0b21f5676b966c552dc97e69134'],
  [token, '608624aab7a3c798e9b6e18d824ce2f49a43871547a0289ba7a8c4b08ebaea57'],
])('one signing call matches the independent EIP-712 encoder for %s', async (asset, digest) => {
  const { op, typedCall } = setup(asset);
  expect(op.checkDeviceId && op.useDevicePassphraseState).toBe(true);
  expect(op.getSupportedProtocols()).toEqual(['V2']);
  const result = await op.run();
  expect(result.digest).toBe(`0x${digest}`);
  expect(result.signature.length).toBe(13546);
  expect(result.publicKey.length).toBe(82);
  expect(result).not.toHaveProperty('sessionId');
  expect(typedCall.mock.calls.map(([name]) => name)).toEqual([
    'PQGetPublicKeyOneKey',
    'PQChunkAckOneKey',
    'PQSignDigestOneKey',
    ...Array(7).fill('PQChunkAckOneKey'),
  ]);
  expect(typedCall.mock.calls[2][2].digest).toBe(digest);
  expect(typedCall.mock.calls.slice(3).map(call => call[2].next_offset)).toEqual([
    1024, 2048, 3072, 4096, 5120, 6144, 6772,
  ]);
});

test.each([
  { chainId: 1 },
  { deviceId: '' },
  { asset: payment.recipient },
  { amount: '0' },
  { amount: '1000000000000001' },
  { asset: token, amount: '10000001' },
  { recipient: native },
  { verifyingContract: native },
])('rejects invalid payment %p', change => {
  expect(() => new EVMSignPQPayment({ payload: { ...payment, ...change } }).init()).toThrow();
});

test('rejects BLE and legacy protocols before requesting a key', async () => {
  const { op, device, typedCall } = setup();
  device.isProtocolV2 = () => false;
  await expect(op.run()).rejects.toThrow();
  device.isProtocolV2 = () => true;
  jest.spyOn(DataManager, 'getSettings').mockReturnValue('desktop-web-ble');
  await expect(op.run()).rejects.toThrow();
  expect(typedCall).not.toHaveBeenCalled();
});

test.each([
  [0, { offset: 1 }],
  [1, { algorithm: 'other' }],
  [2, { session_id: 'cc'.repeat(16) }],
  [3, { kind: 1 }],
  [4, { total: 1 }],
  [5, { payload: 'ff' }],
  [9, { algorithm: 'other' }],
] as const)('refuses inconsistent reply %i', async (index, change) => {
  const { op, replies } = setup();
  Object.assign(replies[index], change);
  await expect(op.run()).rejects.toThrow();
});

test('cancellation after key generation prevents the signing command', async () => {
  const { op, typedCall } = setup();
  const controller = new AbortController();
  op.abortSignal = controller.signal;
  const pending = op.run();
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(typedCall).toHaveBeenCalledTimes(1);
});
