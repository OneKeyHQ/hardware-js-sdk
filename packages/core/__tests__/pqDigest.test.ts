import { HardwareErrorCode } from '@onekeyfe/hd-shared';
import transport, { DeviceType } from '@onekeyfe/hd-transport';

import { initConnector, initCore } from '../src/core';
import PQGetPublicKey from '../src/api/pq/PQGetPublicKey';
import PQSignDigest from '../src/api/pq/PQSignDigest';
import messagesJson from '../src/data/messages/messages-protocol-v2.json';
import { DataManager } from '../src/data-manager';
import TransportManager from '../src/data-manager/TransportManager';
import { DevicePool } from '../src/device/DevicePool';
import { IFRAME, getLogBlockLabel } from '../src/events';
import { PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE } from '../src/protocols/protocol-v2';

import type { Device } from '../src/device/Device';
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

const SESSION_HEX = '000102030405060708090a0b0c0d0e0f';
const SESSION_ID = `0x${SESSION_HEX}`;
const DIGEST_HEX = `00${'11'.repeat(31)}`;
const DIGEST = `0x${DIGEST_HEX}`;
const PUBLIC_KEY_HEX = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(2, '0')).join(
  ''
);
const PQ_SIG_HEX = Array.from({ length: 6772 }, (_, i) =>
  (i % 251).toString(16).padStart(2, '0')
).join('');

const attachDevice = (
  method: PQGetPublicKey | PQSignDigest,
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

describe('PQ digest protobuf messages (protocol V2)', () => {
  test.each([
    ['PQGetPublicKeyOneKey', 20140],
    ['PQSignDigestOneKey', 20141],
    ['PQChunkOneKey', 20142],
    ['PQChunkAckOneKey', 20143],
    ['PQDoneOneKey', 20144],
  ])('%s has wire type %d', (name, typeId) => {
    expect(createMessageFromName(messages, name).messageTypeId).toBe(typeId);
  });

  test('encodes empty PQGetPublicKeyOneKey and preserves leading zeros on PQSignDigestOneKey', () => {
    expect(roundTrip('PQGetPublicKeyOneKey', {})).toEqual({});

    const method = new PQSignDigest({
      id: 1,
      payload: {
        method: 'pqSignDigest',
        sessionId: SESSION_ID,
        digest: DIGEST,
      },
    });
    method.init();

    expect(
      roundTrip('PQSignDigestOneKey', method.params as unknown as Record<string, unknown>)
    ).toEqual({
      session_id: SESSION_HEX,
      digest: DIGEST_HEX,
    });
  });
});

describe('PQGetPublicKey & PQSignDigest methods', () => {
  let getSettingsSpy: jest.SpyInstance;

  beforeEach(() => {
    getSettingsSpy = jest.spyOn(DataManager, 'getSettings').mockReturnValue('webusb' as any);
  });

  afterEach(() => {
    getSettingsSpy.mockRestore();
  });

  test('pqGetPublicKey streams 40-byte key chunk, passes 150s timeout, and keeps USB session', async () => {
    const method = new PQGetPublicKey({
      id: 1,
      payload: { method: 'pqGetPublicKey' },
    });
    method.init();

    const typedCall = jest
      .fn()
      .mockResolvedValueOnce({
        type: 'PQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          total: 40,
          offset: 0,
          payload: PUBLIC_KEY_HEX,
        },
      })
      .mockResolvedValueOnce({
        type: 'PQDoneOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          algorithm: 'leanSPHINCS:160-v1',
        },
      });
    const device = attachDevice(method, typedCall);

    const result = await method.run();

    expect(typedCall).toHaveBeenNthCalledWith(
      1,
      'PQGetPublicKeyOneKey',
      'PQChunkOneKey',
      {},
      { timeoutMs: 150_000 }
    );
    expect(typedCall).toHaveBeenNthCalledWith(
      2,
      'PQChunkAckOneKey',
      'PQDoneOneKey',
      {
        session_id: SESSION_HEX,
        kind: 1,
        next_offset: 40,
      },
      { timeoutMs: 150_000 }
    );
    expect(device.keepSession).toBe(true);
    expect(result).toEqual({
      sessionId: SESSION_ID,
      publicKey: `0x${PUBLIC_KEY_HEX}`,
      algorithm: 'leanSPHINCS:160-v1',
    });
  });

  test('pqGetPublicKey rejects BLE transport and clears keepSession on protocol mismatch', async () => {
    getSettingsSpy.mockReturnValue('react-native' as any);
    const bleMethod = new PQGetPublicKey({
      id: 1,
      payload: { method: 'pqGetPublicKey' },
    });
    bleMethod.init();
    attachDevice(bleMethod, jest.fn());
    await expect(bleMethod.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceNotSupportMethod,
    });

    getSettingsSpy.mockReturnValue('webusb' as any);
    const badDoneMethod = new PQGetPublicKey({
      id: 2,
      payload: { method: 'pqGetPublicKey' },
    });
    badDoneMethod.init();
    const badTypedCall = jest
      .fn()
      .mockResolvedValueOnce({
        type: 'PQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          total: 40,
          offset: 0,
          payload: PUBLIC_KEY_HEX,
        },
      })
      .mockResolvedValueOnce({
        type: 'PQDoneOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 1,
          algorithm: 'ML-DSA-44',
        },
      });
    const device = attachDevice(badDoneMethod, badTypedCall, { keepSession: true });

    await expect(badDoneMethod.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.ResponseUnexpectTypeError,
    });
    expect(device.keepSession).toBe(false);
  });

  test('pqSignDigest validates 16B sessionId & 32B digest, streams 7 chunks (6772B), and closes keepSession', async () => {
    const badDigest = new PQSignDigest({
      id: 1,
      payload: { method: 'pqSignDigest', sessionId: SESSION_ID, digest: '0x1234' } as any,
    });
    expect(() => badDigest.init()).toThrow();

    const method = new PQSignDigest({
      id: 2,
      payload: { method: 'pqSignDigest', sessionId: SESSION_ID, digest: DIGEST },
    });
    method.init();
    expect(method.useDevicePassphraseState).toBe(false);
    expect(method.unlockPolicy).toBe('none');

    const offsets = [0, 1024, 2048, 3072, 4096, 5120, 6144];
    const typedCall = jest.fn();
    offsets.forEach(offset => {
      typedCall.mockResolvedValueOnce({
        type: 'PQChunkOneKey',
        message: {
          session_id: SESSION_HEX,
          kind: 2,
          total: 6772,
          offset,
          payload: PQ_SIG_HEX.slice(offset * 2, (offset + 1024) * 2),
        },
      });
    });
    typedCall.mockResolvedValueOnce({
      type: 'PQDoneOneKey',
      message: {
        session_id: SESSION_HEX,
        kind: 2,
        algorithm: 'leanSPHINCS:160-v1',
      },
    });

    const device = attachDevice(method, typedCall, { keepSession: true });
    const result = await method.run();

    expect(typedCall).toHaveBeenCalledTimes(8);
    expect(typedCall).toHaveBeenNthCalledWith(
      1,
      'PQSignDigestOneKey',
      'PQChunkOneKey',
      { session_id: SESSION_HEX, digest: DIGEST_HEX },
      { timeoutMs: 150_000 }
    );
    expect(typedCall).toHaveBeenNthCalledWith(
      8,
      'PQChunkAckOneKey',
      'PQDoneOneKey',
      { session_id: SESSION_HEX, kind: 2, next_offset: 6772 },
      { timeoutMs: 150_000 }
    );
    expect(device.keepSession).toBe(false);
    expect(result).toEqual({
      sessionId: SESSION_ID,
      signature: `0x${PQ_SIG_HEX}`,
      algorithm: 'leanSPHINCS:160-v1',
    });
  });

  test('logBlockEvent redacts pqGetPublicKey and pqSignDigest', () => {
    expect(getLogBlockLabel({ payload: { method: 'pqGetPublicKey' } })).toBe('pqGetPublicKey');
    expect(getLogBlockLabel({ payload: { method: 'pqSignDigest' } })).toBe('pqSignDigest');
  });

  test('keeps USB acquisition and skips DeviceInfoGet/Status between pqGetPublicKey and pqSignDigest', async () => {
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
          path: 'usb-pq-digest-1',
          name: 'OneKey Pro 2',
          commType: 'usb',
          protocolType: 'V2',
          vendorId: 0x1209,
          productId: 0x53c1,
        },
      ]),
      acquire: jest.fn().mockResolvedValue('usb-pq-digest-1'),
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
                  serial_no: 'PR2PQDIGEST',
                },
                main_mcu: { application: { version: '4.15.0' } },
              },
            });
          case 'ProtocolInfoRequest':
            return Promise.resolve({
              type: 'ProtocolInfo',
              message: {
                version: 1,
                build_fingerprint: 'application__4.15.0__3c0f2a7__DEBUG__PQ',
                supported_messages: [PROTOCOL_V2_DEVICE_STATUS_GET_MESSAGE_TYPE],
              },
            });
          case 'DeviceStatusGet':
            return Promise.resolve({
              type: 'DeviceStatus',
              message: {
                init_states: true,
                unlocked: true,
                device_id: 'pro2-pq-digest-device',
              },
            });
          case 'PQGetPublicKeyOneKey':
            return Promise.resolve({
              type: 'PQChunkOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 1,
                total: 40,
                offset: 0,
                payload: PUBLIC_KEY_HEX,
              },
            });
          case 'PQSignDigestOneKey': {
            signChunkIdx = 0;
            const offset = offsets[signChunkIdx];
            signChunkIdx += 1;
            return Promise.resolve({
              type: 'PQChunkOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 2,
                total: 6772,
                offset,
                payload: PQ_SIG_HEX.slice(offset * 2, (offset + 1024) * 2),
              },
            });
          }
          case 'PQChunkAckOneKey':
            if (sentMessages[sentMessages.length - 2] === 'PQGetPublicKeyOneKey') {
              return Promise.resolve({
                type: 'PQDoneOneKey',
                message: {
                  session_id: SESSION_HEX,
                  kind: 1,
                  algorithm: 'leanSPHINCS:160-v1',
                },
              });
            }
            if (signChunkIdx < offsets.length) {
              const offset = offsets[signChunkIdx];
              signChunkIdx += 1;
              return Promise.resolve({
                type: 'PQChunkOneKey',
                message: {
                  session_id: SESSION_HEX,
                  kind: 2,
                  total: 6772,
                  offset,
                  payload: PQ_SIG_HEX.slice(offset * 2, (offset + 1024) * 2),
                },
              });
            }
            return Promise.resolve({
              type: 'PQDoneOneKey',
              message: {
                session_id: SESSION_HEX,
                kind: 2,
                algorithm: 'leanSPHINCS:160-v1',
              },
            });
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
      const pubRes = await core.handleMessage({
        id: 1,
        type: IFRAME.CALL,
        payload: {
          method: 'pqGetPublicKey',
          connectId: 'PR2PQDIGEST',
          retryCount: 1,
          pollIntervalTime: 50,
        },
      } as any);

      expect(pubRes).toMatchObject({
        success: true,
        payload: {
          sessionId: SESSION_ID,
          publicKey: `0x${PUBLIC_KEY_HEX}`,
          algorithm: 'leanSPHINCS:160-v1',
        },
      });

      const acquiresAfterPub = mockTransport.acquire.mock.calls.length;
      const releasesAfterPub = mockTransport.release.mock.calls.length;
      expect(acquiresAfterPub).toBeGreaterThan(releasesAfterPub);

      const messagesBeforeSign = sentMessages.length;

      const signRes = await core.handleMessage({
        id: 2,
        type: IFRAME.CALL,
        payload: {
          method: 'pqSignDigest',
          connectId: 'PR2PQDIGEST',
          retryCount: 1,
          pollIntervalTime: 50,
          sessionId: SESSION_ID,
          digest: DIGEST,
        },
      } as any);

      expect(signRes).toMatchObject({
        success: true,
        payload: {
          sessionId: SESSION_ID,
          signature: `0x${PQ_SIG_HEX}`,
          algorithm: 'leanSPHINCS:160-v1',
        },
      });

      expect(sentMessages.slice(messagesBeforeSign)).toEqual([
        'PQSignDigestOneKey',
        ...Array(7).fill('PQChunkAckOneKey'),
      ]);
      expect(mockTransport.acquire).toHaveBeenCalledTimes(acquiresAfterPub);
      expect(mockTransport.release).toHaveBeenCalledTimes(releasesAfterPub + 1);
    } finally {
      DevicePool.clearDeviceCache('PR2PQDIGEST');
      await core.dispose();
      TransportManager.transport = previousTransport;
      DataManager.settings = previousSettings;
    }
  });
});
