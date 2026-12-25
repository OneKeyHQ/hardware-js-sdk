import MoneroGetTxKey from '../src/api/monero/MoneroGetTxKey';
import { toHardened } from '../src/api/helpers/pathUtils';

import type { Device } from '../src/device/Device';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const ACCOUNT_0 = [toHardened(44), toHardened(128), toHardened(0)];
const SALT = '11'.repeat(32);
const RAND_MULT = '22'.repeat(32);
const TX_PREFIX_HASH = '33'.repeat(32);
const TX_ENC_KEYS = 'ab'.repeat(76);
const VIEW_PUB_KEY = '44'.repeat(32);
const ACK_SALT = '55'.repeat(32);
const ACK_TX_KEYS = 'cd'.repeat(60);
const ACK_TX_DERIVATIONS = 'ef'.repeat(60);

const basePayload = {
  path: "m/44'/128'/0'",
  salt: SALT,
  randMult: RAND_MULT,
  txEncKeys: TX_ENC_KEYS,
  txPrefixHash: TX_PREFIX_HASH,
};

const createMethod = (payload: Record<string, unknown> = basePayload) =>
  new MoneroGetTxKey({ id: 1, payload: { method: 'moneroGetTxKey', ...payload } });

const attachDevice = (method: MoneroGetTxKey, typedCall: jest.Mock) => {
  const commands = { typedCall };
  method.device = {
    commands,
    getCommands: () => commands,
    toMessageObject: () => ({}),
  } as unknown as Device;
  method.postMessage = jest.fn();
};

describe('MoneroGetTxKey', () => {
  test('maps salt/randMult to salt1/salt2 and returns sealed txKeys for reason 0', async () => {
    const method = createMethod({
      ...basePayload,
      salt: `0x${SALT.toUpperCase()}`,
      txEncKeys: `0x${TX_ENC_KEYS.toUpperCase()}`,
    });
    method.init();
    const typedCall = jest.fn().mockResolvedValue({
      type: 'MoneroGetTxKeyAck',
      message: { salt: ACK_SALT, tx_keys: ACK_TX_KEYS },
    });
    attachDevice(method, typedCall);

    await expect(method.run()).resolves.toEqual({
      path: "m/44'/128'/0'",
      salt: ACK_SALT,
      txKeys: ACK_TX_KEYS,
    });
    expect(typedCall).toHaveBeenCalledWith('MoneroGetTxKeyRequest', 'MoneroGetTxKeyAck', {
      address_n: ACCOUNT_0,
      network_type: 0,
      salt1: SALT,
      salt2: RAND_MULT,
      tx_enc_keys: TX_ENC_KEYS,
      tx_prefix_hash: TX_PREFIX_HASH,
      reason: 0,
    });
  });

  test('passes viewPublicKey and returns txDerivations for reason 1', async () => {
    const method = createMethod({
      ...basePayload,
      networkType: 2,
      reason: 1,
      viewPublicKey: VIEW_PUB_KEY,
    });
    method.init();
    const typedCall = jest.fn().mockResolvedValue({
      type: 'MoneroGetTxKeyAck',
      message: { salt: ACK_SALT, tx_derivations: ACK_TX_DERIVATIONS },
    });
    attachDevice(method, typedCall);

    await expect(method.run()).resolves.toEqual({
      path: "m/44'/128'/0'",
      salt: ACK_SALT,
      txDerivations: ACK_TX_DERIVATIONS,
    });
    expect(typedCall).toHaveBeenCalledWith('MoneroGetTxKeyRequest', 'MoneroGetTxKeyAck', {
      address_n: ACCOUNT_0,
      network_type: 2,
      salt1: SALT,
      salt2: RAND_MULT,
      tx_enc_keys: TX_ENC_KEYS,
      tx_prefix_hash: TX_PREFIX_HASH,
      reason: 1,
      view_public_key: VIEW_PUB_KEY,
    });
  });

  test.each([
    ['short salt', { salt: 'aa' }],
    ['short randMult', { randMult: 'bb' }],
    ['short txPrefixHash', { txPrefixHash: 'cc' }],
    ['odd-length txEncKeys', { txEncKeys: 'abc' }],
    ['empty txEncKeys', { txEncKeys: '' }],
    ['invalid reason', { reason: 2 }],
    ['missing viewPublicKey for reason 1', { reason: 1 }],
    ['invalid networkType', { networkType: 3 }],
  ])('rejects invalid input: %s', (_, override) => {
    expect(() => createMethod({ ...basePayload, ...override }).init()).toThrow();
  });

  test.each([
    ['missing salt', 0, { tx_keys: ACK_TX_KEYS }],
    ['missing tx_keys for reason 0', 0, { salt: ACK_SALT }],
    ['missing tx_derivations for reason 1', 1, { salt: ACK_SALT, tx_keys: ACK_TX_KEYS }],
  ])('rejects incomplete ack: %s', async (_, reason, message) => {
    const method = createMethod({
      ...basePayload,
      reason,
      ...(reason === 1 ? { viewPublicKey: VIEW_PUB_KEY } : {}),
    });
    method.init();
    attachDevice(method, jest.fn().mockResolvedValue({ type: 'MoneroGetTxKeyAck', message }));

    await expect(method.run()).rejects.toThrow();
  });
});
