import transport from '@onekeyfe/hd-transport';

import EVMPQCreateSession from '../src/api/evm/EVMPQCreateSession';
import EVMPQSignTransfer from '../src/api/evm/EVMPQSignTransfer';
import messagesJson from '../src/data/messages/messages-protocol-v2.json';

import type * as protobuf from 'protobufjs/light';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const {
  createMessageFromName,
  decodeProtobuf: decode,
  encodeProtobuf: encode,
  parseConfigure,
} = transport;
const messages = parseConfigure(messagesJson as protobuf.INamespace);

const roundTrip = (name: string, data: Record<string, unknown>) => {
  const { Message } = createMessageFromName(messages, name);
  return decode(Message, encode(Message, data));
};

const OWNER = `0x00${'11'.repeat(19)}`;
const ACCOUNT = `0x00${'22'.repeat(19)}`;
const TOKEN = `0x00${'33'.repeat(19)}`;
const SESSION_ID = `0x00${'aa'.repeat(15)}`;

describe('Ethereum PQ protobuf messages (protocol V2)', () => {
  test.each([
    ['EthereumPQCreateSessionOneKey', 20130],
    ['EthereumPQSignTransferOneKey', 20131],
    ['EthereumPQChunkOneKey', 20132],
    ['EthereumPQChunkAckOneKey', 20133],
    ['EthereumPQDoneOneKey', 20134],
  ])('%s has wire type %d', (name, typeId) => {
    expect(createMessageFromName(messages, name).messageTypeId).toBe(typeId);
  });

  test('create session request preserves leading zeroes on fixed-width byte fields', () => {
    const method = new EVMPQCreateSession({
      id: 1,
      payload: {
        method: 'evmPQCreateSession',
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
      },
    });
    method.init();
    const decoded = roundTrip(
      'EthereumPQCreateSessionOneKey',
      method.params as unknown as Record<string, unknown>
    );

    expect(decoded).toEqual({
      address_n: [0x8000002c, 0x8000003c, 0x80000000, 0, 0],
      expected_address: OWNER.slice(2),
      chain_id: 31337,
      account: ACCOUNT.slice(2),
      token: TOKEN.slice(2),
    });
  });

  test('sign transfer request encodes and decodes with exact uint32 parameters', () => {
    const method = new EVMPQSignTransfer({
      id: 1,
      payload: {
        method: 'evmPQSignTransfer',
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
        sessionId: SESSION_ID,
        nonce: 7,
      },
    });
    method.init();
    const decoded = roundTrip(
      'EthereumPQSignTransferOneKey',
      method.params as unknown as Record<string, unknown>
    );

    expect(decoded).toEqual({
      address_n: [0x8000002c, 0x8000003c, 0x80000000, 0, 0],
      expected_address: OWNER.slice(2),
      chain_id: 31337,
      account: ACCOUNT.slice(2),
      token: TOKEN.slice(2),
      session_id: SESSION_ID.slice(2),
      recipient: OWNER.slice(2),
      amount: 1_000_000,
      account_nonce: 0,
      nonce: 7,
      gas_limit: 1_000_000,
      max_gas_fee: 2_000_000_000,
      max_priority_fee: 100_000_000,
    });
  });

  test('chunk, chunk ack, and done messages preserve explicit y_parity = 0 and omit absent optionals', () => {
    const chunk = roundTrip('EthereumPQChunkOneKey', {
      session_id: SESSION_ID.slice(2),
      kind: 2,
      total: 6772,
      offset: 6144,
      payload: 'ab'.repeat(628),
    });
    expect(chunk).toEqual({
      session_id: SESSION_ID.slice(2),
      kind: 2,
      total: 6772,
      offset: 6144,
      payload: 'ab'.repeat(628),
    });

    const ack = roundTrip('EthereumPQChunkAckOneKey', {
      session_id: SESSION_ID.slice(2),
      kind: 2,
      next_offset: 6772,
    });
    expect(ack).toEqual({
      session_id: SESSION_ID.slice(2),
      kind: 2,
      next_offset: 6772,
    });

    const doneKind1 = roundTrip('EthereumPQDoneOneKey', {
      session_id: SESSION_ID.slice(2),
      kind: 1,
      owner: OWNER.slice(2),
      algorithm: 'leanSPHINCS:160-v1',
    });
    expect(doneKind1).toEqual({
      session_id: SESSION_ID.slice(2),
      kind: 1,
      owner: OWNER.slice(2),
      algorithm: 'leanSPHINCS:160-v1',
      unsigned_hash: null,
      r: null,
      s: null,
      y_parity: null,
    });

    const doneKind2ZeroParity = roundTrip('EthereumPQDoneOneKey', {
      session_id: SESSION_ID.slice(2),
      kind: 2,
      owner: OWNER.slice(2),
      algorithm: 'leanSPHINCS:160-v1',
      unsigned_hash: '00'.repeat(32),
      r: '11'.repeat(32),
      s: '22'.repeat(32),
      y_parity: 0,
    });
    expect(doneKind2ZeroParity).toEqual({
      session_id: SESSION_ID.slice(2),
      kind: 2,
      owner: OWNER.slice(2),
      algorithm: 'leanSPHINCS:160-v1',
      unsigned_hash: '00'.repeat(32),
      r: '11'.repeat(32),
      s: '22'.repeat(32),
      y_parity: 0,
    });
  });
});
