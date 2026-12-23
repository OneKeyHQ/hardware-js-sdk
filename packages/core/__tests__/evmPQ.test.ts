import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceType } from '@onekeyfe/hd-transport';

import { initConnector, initCore } from '../src/core';
import EVMPQCreateSession from '../src/api/evm/EVMPQCreateSession';
import EVMPQSignTransfer from '../src/api/evm/EVMPQSignTransfer';
import { DataManager } from '../src/data-manager';
import TransportManager from '../src/data-manager/TransportManager';
import { DevicePool } from '../src/device/DevicePool';
import { IFRAME, getLogBlockLabel } from '../src/events';
import { PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE } from '../src/protocols/protocol-v2';

import type { Device } from '../src/device/Device';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const OWNER_HEX = `00${'01'.repeat(19)}`;
const ACCOUNT_HEX = `00${'02'.repeat(19)}`;
const TOKEN_HEX = `00${'03'.repeat(19)}`;
const OWNER = `0x${OWNER_HEX}`;
const ACCOUNT = `0x${ACCOUNT_HEX}`;
const TOKEN = `0x${TOKEN_HEX}`;
const SESSION_HEX = '000102030405060708090a0b0c0d0e0f';
const SESSION_ID = `0x${SESSION_HEX}`;
const PUBLIC_KEY_HEX = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(2, '0')).join(
  ''
);
const PQ_SIG_HEX = Array.from({ length: 6772 }, (_, i) =>
  (i % 251).toString(16).padStart(2, '0')
).join('');
const UNSIGNED_HASH_HEX = '8ee32eb3eaf5e9823fa7bdfce6b2836b81a4c7dbf54a066acd8a07a33dda27db';
const R_HEX = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
const S_HEX = Array.from({ length: 32 }, (_, i) => (i + 32).toString(16).padStart(2, '0')).join('');

const attachDevice = (
  method: EVMPQCreateSession | EVMPQSignTransfer,
  typedCall: jest.Mock,
  options?: { isProtocolV2?: boolean; keepSession?: boolean }
) => {
  const commands = { typedCall };
  const device = {
    commands,
    getCommands: () => commands,
    isProtocolV2: () => options?.isProtocolV2 ?? true,
    keepSession: options?.keepSession ?? false,
    toMessageObject: () => ({}),
  } as unknown as Device;
  method.device = device;
  method.postMessage = jest.fn();
  return device;
};

describe('EVMPQCreateSession', () => {
  let getSettingsSpy: jest.SpyInstance;

  beforeEach(() => {
    getSettingsSpy = jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as any);
  });

  afterEach(() => {
    getSettingsSpy.mockRestore();
  });

  test('streams public key chunk, acknowledges exact byte length, validates Done, and keeps USB session', async () => {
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

    const typedCall = jest
      .fn()
      .mockResolvedValueOnce({
        type: 'EthereumPQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          total: 40,
          offset: 0,
          payload: PUBLIC_KEY_HEX,
        },
      })
      .mockResolvedValueOnce({
        type: 'EthereumPQDoneOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          owner: OWNER_HEX,
          algorithm: 'leanSPHINCS:160-v1',
          unsigned_hash: null,
          r: null,
          s: null,
          y_parity: null,
        },
      });
    const device = attachDevice(method, typedCall);

    await expect(method.run()).resolves.toEqual({
      sessionId: SESSION_ID,
      publicKey: `0x${PUBLIC_KEY_HEX}`,
      owner: OWNER,
      algorithm: 'leanSPHINCS:160-v1',
    });

    expect(device.keepSession).toBe(true);
    expect(typedCall).toHaveBeenNthCalledWith(
      1,
      'EthereumPQCreateSessionOneKey',
      'EthereumPQChunkOneKey',
      {
        address_n: [0x8000002c, 0x8000003c, 0x80000000, 0, 0],
        expected_address: OWNER_HEX,
        chain_id: '31337',
        account: ACCOUNT_HEX,
        token: TOKEN_HEX,
      }
    );
    expect(typedCall).toHaveBeenNthCalledWith(
      2,
      'EthereumPQChunkAckOneKey',
      'EthereumPQDoneOneKey',
      {
        session_id: SESSION_HEX,
        kind: 1,
        next_offset: 40,
      }
    );
  });

  test('supports dynamic EVM chainIds and derivation paths (e.g. Sepolia 11155111 SLIP-44, Base Sepolia 84532, Mainnet 1)', () => {
    const sepolia = new EVMPQCreateSession({
      id: 1,
      payload: {
        method: 'evmPQCreateSession',
        path: "m/44'/1'/0'/0/3",
        chainId: '11155111',
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
      },
    });
    sepolia.init();
    expect(sepolia.params).toEqual({
      address_n: [0x8000002c, 0x80000001, 0x80000000, 0, 3],
      expected_address: OWNER_HEX,
      chain_id: '11155111',
      account: ACCOUNT_HEX,
      token: TOKEN_HEX,
    });

    const baseSepolia = new EVMPQCreateSession({
      id: 2,
      payload: {
        method: 'evmPQCreateSession',
        path: "m/44'/60'/0'/0/0",
        chainId: 84532,
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
      },
    });
    baseSepolia.init();
    expect(baseSepolia.params.chain_id).toBe('84532');
  });

  test.each([
    ['too long path', { path: "m/44'/60'/0'/0/0/1" }],
    ['fractional path', { path: "m/44'/60'/0.5'/0/0" }],
    ['zero chainId', { chainId: 0 }],
    ['unsafe chainId number', { chainId: 2 ** 53 }],
    ['zero expectedAddress', { expectedAddress: `0x${'00'.repeat(20)}` }],
    ['zero account', { account: `0x${'00'.repeat(20)}` }],
    ['zero token', { token: `0x${'00'.repeat(20)}` }],
    ['account equals owner', { account: OWNER }],
    ['token equals owner', { token: OWNER }],
    ['token equals account', { token: ACCOUNT }],
  ])('rejects invalid creation params (%s)', (_label, overrides) => {
    const method = new EVMPQCreateSession({
      id: 1,
      payload: {
        method: 'evmPQCreateSession',
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
        ...overrides,
      },
    });
    expect(() => method.init()).toThrow();
  });

  test('rejects BLE transport before touching the wire', async () => {
    getSettingsSpy.mockReturnValue('desktop-web-ble' as any);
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
    const typedCall = jest.fn();
    attachDevice(method, typedCall);

    await expect(method.run()).rejects.toThrow('USB Protocol V2');
    expect(typedCall).not.toHaveBeenCalled();
  });

  test('rejects wrong algorithm and releases keepSession without retrying', async () => {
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
    const typedCall = jest
      .fn()
      .mockResolvedValueOnce({
        type: 'EthereumPQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          total: 40,
          offset: 0,
          payload: PUBLIC_KEY_HEX,
        },
      })
      .mockResolvedValueOnce({
        type: 'EthereumPQDoneOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          owner: OWNER_HEX,
          algorithm: 'ml-dsa-demo',
        },
      });
    const device = attachDevice(method, typedCall, { keepSession: true });

    await expect(method.run()).rejects.toThrow('Unexpected PQ algorithm');
    expect(device.keepSession).toBe(false);
    expect(typedCall).toHaveBeenCalledTimes(2);
  });
});

describe('EVMPQSignTransfer', () => {
  let getSettingsSpy: jest.SpyInstance;

  beforeEach(() => {
    getSettingsSpy = jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as any);
  });

  afterEach(() => {
    getSettingsSpy.mockRestore();
  });

  const createMethod = (overrides?: Record<string, unknown>) =>
    new EVMPQSignTransfer({
      id: 1,
      payload: {
        method: 'evmPQSignTransfer',
        expectedAddress: OWNER,
        account: ACCOUNT,
        token: TOKEN,
        sessionId: SESSION_ID,
        nonce: 7,
        ...overrides,
      },
    });

  test('streams 7 signature chunks, sends 7 ACKs, accepts explicit y_parity = 0, and releases session', async () => {
    const method = createMethod();
    method.init();

    const typedCall = jest.fn();
    const offsets = [0, 1024, 2048, 3072, 4096, 5120, 6144];
    offsets.forEach((offset, index) => {
      const length = index < 6 ? 1024 : 628;
      typedCall.mockResolvedValueOnce({
        type: 'EthereumPQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 2,
          total: 6772,
          offset,
          payload: PQ_SIG_HEX.slice(offset * 2, (offset + length) * 2),
        },
      });
    });
    typedCall.mockResolvedValueOnce({
      type: 'EthereumPQDoneOneKey',
      message: {
        session_id: SESSION_HEX,
        kind: 2,
        owner: OWNER_HEX,
        algorithm: 'leanSPHINCS:160-v1',
        unsigned_hash: UNSIGNED_HASH_HEX,
        r: R_HEX,
        s: S_HEX,
        y_parity: 0,
      },
    });

    const device = attachDevice(method, typedCall, { keepSession: true });

    await expect(method.run()).resolves.toEqual({
      sessionId: SESSION_ID,
      owner: OWNER,
      algorithm: 'leanSPHINCS:160-v1',
      pqSignature: `0x${PQ_SIG_HEX}`,
      unsignedHash: `0x${UNSIGNED_HASH_HEX}`,
      r: `0x${R_HEX}`,
      s: `0x${S_HEX}`,
      yParity: 0,
    });

    expect(device.keepSession).toBe(false);
    expect(typedCall).toHaveBeenCalledTimes(8);
    expect(typedCall).toHaveBeenNthCalledWith(
      1,
      'EthereumPQSignTransferOneKey',
      'EthereumPQChunkOneKey',
      {
        address_n: [0x8000002c, 0x8000003c, 0x80000000, 0, 0],
        expected_address: OWNER_HEX,
        chain_id: '31337',
        account: ACCOUNT_HEX,
        token: TOKEN_HEX,
        session_id: SESSION_HEX,
        recipient: OWNER_HEX,
        amount: '1000000',
        account_nonce: '0',
        nonce: '7',
        gas_limit: '1000000',
        max_gas_fee: '2000000000',
        max_priority_fee: '100000000',
      }
    );

    const expectedAcks = [1024, 2048, 3072, 4096, 5120, 6144, 6772];
    expectedAcks.forEach((nextOffset, idx) => {
      expect(typedCall).toHaveBeenNthCalledWith(
        idx + 2,
        'EthereumPQChunkAckOneKey',
        idx === expectedAcks.length - 1 ? 'EthereumPQDoneOneKey' : 'EthereumPQChunkOneKey',
        {
          session_id: SESSION_HEX,
          kind: 2,
          next_offset: nextOffset,
        }
      );
    });
  });

  test('supports dynamic recipient, chainId, accountNonce, fees, and uint256 _be fields', () => {
    const recipient = `0x${'99'.repeat(20)}`;
    const method = createMethod({
      path: "m/44'/1'/0'/0/0",
      chainId: 11155111,
      recipient,
      amount: (10n ** 18n).toString(),
      accountNonce: 21,
      nonce: '4294967329',
      gasLimit: 500_000,
      maxGasFee: (2n ** 70n + 42n).toString(),
      maxPriorityFee: '0',
    });
    method.init();
    expect(method.params).toEqual({
      address_n: [0x8000002c, 0x80000001, 0x80000000, 0, 0],
      expected_address: OWNER_HEX,
      chain_id: '11155111',
      account: ACCOUNT_HEX,
      token: TOKEN_HEX,
      session_id: SESSION_HEX,
      recipient: '99'.repeat(20),
      amount: '1000000000000000000',
      account_nonce: '21',
      nonce: '4294967329',
      gas_limit: '500000',
      max_gas_fee_be: '40000000000000002a',
      max_priority_fee: '0',
    });
  });

  test.each([
    ['zero chainId', { chainId: 0 }],
    ['bad recipient hex', { recipient: '0x1234' }],
    ['zero gasLimit', { gasLimit: 0 }],
    ['maxPriorityFee > maxGasFee', { maxGasFee: 100, maxPriorityFee: 101 }],
    ['amount overflows uint256', { amount: (2n ** 256n).toString() }],
    ['negative nonce', { nonce: -1 }],
  ])('rejects invalid transfer params (%s)', (_label, overrides) => {
    const method = createMethod(overrides);
    expect(() => method.init()).toThrow();
  });

  test('rejects missing y_parity on kind 2 Done and never retries', async () => {
    const method = createMethod();
    method.init();

    const typedCall = jest.fn();
    [0, 1024, 2048, 3072, 4096, 5120, 6144].forEach((offset, index) => {
      const length = index < 6 ? 1024 : 628;
      typedCall.mockResolvedValueOnce({
        type: 'EthereumPQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 2,
          total: 6772,
          offset,
          payload: PQ_SIG_HEX.slice(offset * 2, (offset + length) * 2),
        },
      });
    });
    typedCall.mockResolvedValueOnce({
      type: 'EthereumPQDoneOneKey',
      message: {
        session_id: SESSION_HEX,
        kind: 2,
        owner: OWNER_HEX,
        algorithm: 'leanSPHINCS:160-v1',
        unsigned_hash: UNSIGNED_HASH_HEX,
        r: R_HEX,
        s: S_HEX,
        y_parity: null,
      },
    });

    const device = attachDevice(method, typedCall, { keepSession: true });

    await expect(method.run()).rejects.toThrow('Invalid PQ y_parity');
    expect(device.keepSession).toBe(false);
    expect(typedCall).toHaveBeenCalledTimes(8);
  });

  test('propagates user cancellation error without retrying and releases session', async () => {
    const method = createMethod();
    method.init();
    const typedCall = jest
      .fn()
      .mockRejectedValueOnce(ERRORS.TypedError(HardwareErrorCode.ActionCancelled));
    const device = attachDevice(method, typedCall, { keepSession: true });

    await expect(method.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.ActionCancelled,
    });
    expect(device.keepSession).toBe(false);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  test('logBlockEvent redacts both PQ methods', () => {
    expect(getLogBlockLabel({ payload: { method: 'evmPQCreateSession' } })).toBe(
      'evmPQCreateSession'
    );
    expect(getLogBlockLabel({ payload: { method: 'evmPQSignTransfer' } })).toBe(
      'evmPQSignTransfer'
    );
  });
});

describe('Core PQ USB session continuity', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('keeps USB acquisition and sends no extra session/status messages between evmPQCreateSession and evmPQSignTransfer', async () => {
    const previousTransport = TransportManager.transport;
    const previousSettings = { ...DataManager.settings };
    const sentMessages: string[] = [];
    const offsets = [0, 1024, 2048, 3072, 4096, 5120, 6144];
    let signChunkIdx = 0;

    const mockTransport = {
      name: 'MockWebUsbTransport',
      init: jest.fn().mockResolvedValue(undefined),
      configure: jest.fn().mockResolvedValue(undefined),
      configureProtocolV2: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => 'V2'),
      enumerate: jest.fn().mockResolvedValue([
        {
          path: 'usb-pq-1',
          name: 'OneKey Pro 2',
          commType: 'usb',
          protocolType: 'V2',
          vendorId: 0x1209,
          productId: 0x53c1,
        },
      ]),
      acquire: jest.fn().mockResolvedValue('usb-pq-1'),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn((_session: string, name: string) => {
        sentMessages.push(name);
        switch (name) {
          case 'DeviceInfoGet':
            return Promise.resolve({
              type: 'DeviceInfo',
              message: {
                hw: {
                  Device_type: DeviceType.PRO2,
                  serial_no: 'PR2PQ001',
                },
                main_mcu: { application: { version: '4.15.0' } },
              },
            });
          case 'ProtocolInfoRequest':
            return Promise.resolve({
              type: 'ProtocolInfo',
              message: {
                version: 1,
                build_fingerprint: 'application__4.15.0__4929c79__DEBUG__PQ',
                supported_messages: [PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE],
              },
            });
          case 'DeviceStatusGet':
            return Promise.resolve({
              type: 'DeviceStatus',
              message: {
                init_states: true,
                unlocked: true,
                device_id: 'pro2-pq-device',
              },
            });
          case 'EthereumPQCreateSessionOneKey':
            return Promise.resolve({
              type: 'EthereumPQChunkOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 1,
                total: 40,
                offset: 0,
                payload: PUBLIC_KEY_HEX,
              },
            });
          case 'EthereumPQChunkAckOneKey':
            if (sentMessages[sentMessages.length - 2] === 'EthereumPQCreateSessionOneKey') {
              return Promise.resolve({
                type: 'EthereumPQDoneOneKey',
                message: {
                  session_id: SESSION_HEX,
                  kind: 1,
                  owner: OWNER_HEX,
                  algorithm: 'leanSPHINCS:160-v1',
                  unsigned_hash: null,
                  r: null,
                  s: null,
                  y_parity: null,
                },
              });
            }
            if (signChunkIdx < offsets.length) {
              const offset = offsets[signChunkIdx++];
              const len = signChunkIdx < offsets.length ? 1024 : 628;
              return Promise.resolve({
                type: 'EthereumPQChunkOneKey',
                message: {
                  session_id: SESSION_HEX,
                  kind: 2,
                  total: 6772,
                  offset,
                  payload: PQ_SIG_HEX.slice(offset * 2, (offset + len) * 2),
                },
              });
            }
            return Promise.resolve({
              type: 'EthereumPQDoneOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 2,
                owner: OWNER_HEX,
                algorithm: 'leanSPHINCS:160-v1',
                unsigned_hash: UNSIGNED_HASH_HEX,
                r: R_HEX,
                s: S_HEX,
                y_parity: 0,
              },
            });
          case 'EthereumPQSignTransferOneKey': {
            signChunkIdx = 1;
            const offset = offsets[0];
            return Promise.resolve({
              type: 'EthereumPQChunkOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 2,
                total: 6772,
                offset,
                payload: PQ_SIG_HEX.slice(offset * 2, (offset + 1024) * 2),
              },
            });
          }
          default:
            return Promise.reject(new Error(`Unexpected transport call: ${name}`));
        }
      }),
    };

    jest.spyOn(DataManager, 'load').mockResolvedValue(undefined as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined as never);
    TransportManager.transport = mockTransport as never;
    DataManager.settings = {
      ...previousSettings,
      env: 'webusb',
      connectSrc: 'https://example.com/',
    };
    const core = initCore();
    initConnector();

    try {
      const createRes = await core.handleMessage({
        id: 1,
        type: IFRAME.CALL,
        payload: {
          method: 'evmPQCreateSession',
          connectId: 'PR2PQ001',
          retryCount: 1,
          pollIntervalTime: 50,
          expectedAddress: OWNER,
          account: ACCOUNT,
          token: TOKEN,
        },
      } as any);

      expect(createRes).toMatchObject({
        success: true,
        payload: {
          sessionId: SESSION_ID,
          publicKey: `0x${PUBLIC_KEY_HEX}`,
          owner: OWNER,
          algorithm: 'leanSPHINCS:160-v1',
        },
      });
      // Initial discovery released once, then evmPQCreateSession kept its active USB session.
      const acquiresAfterCreate = mockTransport.acquire.mock.calls.length;
      const releasesAfterCreate = mockTransport.release.mock.calls.length;
      expect(acquiresAfterCreate).toBeGreaterThan(releasesAfterCreate);

      const createMsgIndex = sentMessages.indexOf('EthereumPQCreateSessionOneKey');
      expect(createMsgIndex).toBeGreaterThanOrEqual(0);
      const messagesBeforeSign = sentMessages.length;

      const signRes = await core.handleMessage({
        id: 2,
        type: IFRAME.CALL,
        payload: {
          method: 'evmPQSignTransfer',
          connectId: 'PR2PQ001',
          retryCount: 1,
          pollIntervalTime: 50,
          expectedAddress: OWNER,
          account: ACCOUNT,
          token: TOKEN,
          sessionId: SESSION_ID,
          nonce: 7,
        },
      } as any);

      expect(signRes).toMatchObject({
        success: true,
        payload: {
          sessionId: SESSION_ID,
          owner: OWNER,
          algorithm: 'leanSPHINCS:160-v1',
          pqSignature: `0x${PQ_SIG_HEX}`,
          unsignedHash: `0x${UNSIGNED_HASH_HEX}`,
          r: `0x${R_HEX}`,
          s: `0x${S_HEX}`,
          yParity: 0,
        },
      });

      // The very first wire message on the second SDK call must be EthereumPQSignTransferOneKey,
      // with zero DeviceInfoGet / ProtocolInfoRequest / DeviceStatusGet / DeviceSessionGet in between.
      expect(sentMessages.slice(messagesBeforeSign)).toEqual([
        'EthereumPQSignTransferOneKey',
        ...Array(7).fill('EthereumPQChunkAckOneKey'),
      ]);
      expect(mockTransport.acquire).toHaveBeenCalledTimes(acquiresAfterCreate);
      expect(mockTransport.release).toHaveBeenCalledTimes(releasesAfterCreate + 1);
    } finally {
      DevicePool.clearDeviceCache('PR2PQ001');
      await core.dispose();
      TransportManager.transport = previousTransport;
      DataManager.settings = previousSettings;
    }
  });

  test('releases kept USB session cleanly if evmPQSignTransfer is cancelled on device', async () => {
    const previousTransport = TransportManager.transport;
    const previousSettings = { ...DataManager.settings };
    const sentMessages: string[] = [];

    const mockTransport = {
      name: 'MockWebUsbTransport',
      init: jest.fn().mockResolvedValue(undefined),
      configure: jest.fn().mockResolvedValue(undefined),
      configureProtocolV2: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn().mockResolvedValue(undefined),
      getProtocolType: jest.fn(() => 'V2'),
      enumerate: jest.fn().mockResolvedValue([
        {
          path: 'usb-pq-2',
          name: 'OneKey Pro 2',
          commType: 'usb',
          protocolType: 'V2',
          vendorId: 0x1209,
          productId: 0x53c1,
        },
      ]),
      acquire: jest.fn().mockResolvedValue('usb-pq-2'),
      release: jest.fn().mockResolvedValue(undefined),
      call: jest.fn((_session: string, name: string) => {
        sentMessages.push(name);
        switch (name) {
          case 'DeviceInfoGet':
            return Promise.resolve({
              type: 'DeviceInfo',
              message: {
                hw: { Device_type: DeviceType.PRO2, serial_no: 'PR2PQ002' },
                main_mcu: { application: { version: '4.15.0' } },
              },
            });
          case 'ProtocolInfoRequest':
            return Promise.resolve({
              type: 'ProtocolInfo',
              message: {
                version: 1,
                build_fingerprint: 'application__4.15.0__4929c79__DEBUG__PQ',
                supported_messages: [PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE],
              },
            });
          case 'DeviceStatusGet':
            return Promise.resolve({
              type: 'DeviceStatus',
              message: { init_states: true, unlocked: true, device_id: 'pro2-pq-device-2' },
            });
          case 'EthereumPQCreateSessionOneKey':
            return Promise.resolve({
              type: 'EthereumPQChunkOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 1,
                total: 40,
                offset: 0,
                payload: PUBLIC_KEY_HEX,
              },
            });
          case 'EthereumPQChunkAckOneKey':
            return Promise.resolve({
              type: 'EthereumPQDoneOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 1,
                owner: OWNER_HEX,
                algorithm: 'leanSPHINCS:160-v1',
                unsigned_hash: null,
                r: null,
                s: null,
                y_parity: null,
              },
            });
          case 'EthereumPQSignTransferOneKey':
            return Promise.reject(ERRORS.TypedError(HardwareErrorCode.ActionCancelled));
          default:
            return Promise.reject(new Error(`Unexpected transport call: ${name}`));
        }
      }),
    };

    jest.spyOn(DataManager, 'load').mockResolvedValue(undefined as never);
    jest.spyOn(DataManager, 'checkAndReloadData').mockResolvedValue(undefined as never);
    TransportManager.transport = mockTransport as never;
    DataManager.settings = {
      ...previousSettings,
      env: 'webusb',
      connectSrc: 'https://example.com/',
    };
    const core = initCore();
    initConnector();

    try {
      const createRes = await core.handleMessage({
        id: 1,
        type: IFRAME.CALL,
        payload: {
          method: 'evmPQCreateSession',
          connectId: 'PR2PQ002',
          retryCount: 1,
          pollIntervalTime: 50,
          expectedAddress: OWNER,
          account: ACCOUNT,
          token: TOKEN,
        },
      } as any);
      expect(createRes.success).toBe(true);

      const releasesAfterCreate = mockTransport.release.mock.calls.length;
      const messagesBeforeSign = sentMessages.length;

      const signRes = await core.handleMessage({
        id: 2,
        type: IFRAME.CALL,
        payload: {
          method: 'evmPQSignTransfer',
          connectId: 'PR2PQ002',
          retryCount: 1,
          pollIntervalTime: 50,
          expectedAddress: OWNER,
          account: ACCOUNT,
          token: TOKEN,
          sessionId: SESSION_ID,
          nonce: 7,
        },
      } as any);

      expect(signRes).toMatchObject({
        success: false,
        payload: {
          code: HardwareErrorCode.ActionCancelled,
        },
      });
      expect(sentMessages.slice(messagesBeforeSign)).toEqual(['EthereumPQSignTransferOneKey']);
      expect(mockTransport.release).toHaveBeenCalledTimes(releasesAfterCreate + 1);
    } finally {
      DevicePool.clearDeviceCache('PR2PQ002');
      await core.dispose();
      TransportManager.transport = previousTransport;
      DataManager.settings = previousSettings;
    }
  });
});
