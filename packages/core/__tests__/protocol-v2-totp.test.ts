import { EFirmwareType, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType, LogBlockCommand, TotpAlgorithm } from '@onekeyfe/hd-transport';

import DeviceTimeGet from '../src/api/protocol-v2/DeviceTimeGet';
import DeviceTimeSync from '../src/api/protocol-v2/DeviceTimeSync';
import DeviceTotpExport from '../src/api/protocol-v2/DeviceTotpExport';
import DeviceTotpGetStatus from '../src/api/protocol-v2/DeviceTotpGetStatus';
import DeviceTotpImport from '../src/api/protocol-v2/DeviceTotpImport';
import {
  TOTP_ERROR_SUBCODE,
  TOTP_EXPORT_AUTH_TIMEOUT_MS,
  TOTP_MAX_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  allocateTotpBatchId,
  normalizeImportAccounts,
  normalizeTimeoutMs,
  utf8ByteLength,
} from '../src/api/protocol-v2/totpHelpers';
import DataManager from '../src/data-manager/DataManager';
import { Device } from '../src/device/Device';
import { getLogBlockLabel, getSafeLogPayload } from '../src/events/logBlockEvent';
import { inject } from '../src/inject';
import { runMethodWithUnlockPolicy } from '../src/protocols/protocol-v2/unlockPolicyRunner';

jest.mock('../src/data/config', () => ({
  getSDKVersion: () => '1.2.11',
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.2.11/',
}));

const ALL_TOTP_WIRE_IDS = Object.values(TOTP_WIRE_IDS);
const SECRET_10_A = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa]);
const SECRET_10_B = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01, 0x02, 0x03, 0x04, 0x05]);
const SECRET_HEX_10 = '112233445566778899aa';
const SECRET_HEX_10_ALT = 'aabbccddeeff00112233';

function createMockPro2Device(options?: {
  supportedMessages?: number[];
  deviceStatus?: {
    unlocked?: boolean;
    unlocked_by_attach_to_pin?: boolean;
  };
  unlockResult?: {
    unlocked?: boolean;
    unlocked_by_attach_to_pin?: boolean;
  };
  typedCallImpl?: (type: string, resType: string, message?: any, callOptions?: any) => any;
}) {
  const supportedMessages = options?.supportedMessages ?? ALL_TOTP_WIRE_IDS;
  let currentStatus = {
    unlocked: true,
    unlocked_by_attach_to_pin: false,
    ...(options?.deviceStatus ?? {}),
  };
  const unlockResult = {
    unlocked: true,
    unlocked_by_attach_to_pin: false,
    ...(options?.unlockResult ?? {}),
  };

  const typedCall = jest.fn((type: string, resType: string, message?: any, callOptions?: any) => {
    if (type === 'DeviceStatusGet') {
      return Promise.resolve({ type: 'DeviceStatus', message: currentStatus });
    }
    if (options?.typedCallImpl) {
      return Promise.resolve(options.typedCallImpl(type, resType, message, callOptions));
    }
    return Promise.reject(new Error(`Unexpected typedCall: ${type}`));
  });

  const unlockDevice = jest.fn(() => {
    currentStatus = { ...unlockResult };
    return Promise.resolve(currentStatus);
  });
  const updateProtocolV2Status = jest.fn(status => status);

  const device = {
    isProtocolV2: () => true,
    getCurrentFirmwareType: () => EFirmwareType.Universal,
    ensureProtocolV2RuntimeContext: jest.fn(() =>
      Promise.resolve({
        version: 2,
        build_fingerprint: 'application__1.1.0__deadbeef__PROD__RELEASE',
        supported_messages: supportedMessages,
      })
    ),
    commands: {
      typedCall,
    },
    unlockDevice,
    updateProtocolV2Status,
    toMessageObject: () => ({ connectId: 'pro2-connect-id', deviceType: 'pro2' }),
  };

  return { device, typedCall, unlockDevice };
}

describe('Protocol V2 Authenticator (TOTP) & Time Sync SDK APIs', () => {
  describe('public API registration & sensitive log redaction', () => {
    it('rejects hosted iframe imports and exports before processing accounts or prompting for a PIN', () => {
      const previous = DataManager.settings;
      DataManager.settings = { ...previous, isFrame: true };
      try {
        const importMethod = new DeviceTotpImport({
          id: 1,
          payload: { method: 'deviceTotpImport' },
        });
        const exportMethod = new DeviceTotpExport({
          id: 2,
          payload: { method: 'deviceTotpExport' },
        });
        for (const method of [importMethod, exportMethod]) {
          expect(() => method.init()).toThrow(
            expect.objectContaining({ errorCode: HardwareErrorCode.DeviceNotSupportMethod })
          );
        }
      } finally {
        DataManager.settings = previous;
      }
    });

    it('exposes all TOTP and time sync methods on inject()', () => {
      const call = jest.fn();
      const api = inject({
        call,
        on: jest.fn(),
        off: jest.fn(),
        emit: jest.fn(),
        removeAllListeners: jest.fn(),
        init: jest.fn(),
        updateSettings: jest.fn(),
        dispose: jest.fn(),
        uiResponse: jest.fn(),
        cancel: jest.fn(),
        setDeviceConnectProtocol: jest.fn(),
        getDeviceConnectProtocol: jest.fn(),
      } as any);

      expect(api.deviceTotpGetStatus).toBeInstanceOf(Function);
      expect(api.deviceTotpImport).toBeInstanceOf(Function);
      expect(api.deviceTotpExport).toBeInstanceOf(Function);
      expect(api.deviceTimeSync).toBeInstanceOf(Function);
      expect(api.deviceTimeGet).toBeInstanceOf(Function);
    });

    it('redacts sensitive TOTP payloads in both transport LogBlockCommand and core LogBlockEvent', () => {
      for (const cmd of ['TotpImport', 'TotpExport', 'TotpExportResult']) {
        expect(LogBlockCommand.has(cmd)).toBe(true);
      }

      for (const method of ['deviceTotpImport', 'deviceTotpExport']) {
        const label = getLogBlockLabel({ payload: { method, accounts: [{ secret: 'deadbeef' }] } });
        expect(label).toBe(method);
        expect(getSafeLogPayload({ secret: 'deadbeef' }, label)).toEqual({
          method,
          payload: '[REDACTED]',
        });
      }
    });
  });

  describe('DeviceTotpGetStatus (TotpCountGet 61800 -> TotpCount 61801)', () => {
    it('returns capacity snapshot from TotpCount', async () => {
      const { device } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'TotpCountGet') {
            return {
              type: 'TotpCount',
              message: {
                total: 47,
                capacity: 50,
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpGetStatus({
        id: 1,
        type: 'call',
        payload: { method: 'deviceTotpGetStatus', connectId: 'pro2-connect-id' },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(res).toEqual({
        usedCount: 47,
        maxCount: 50,
        remainingCount: 3,
        isFull: false,
      });
    });

    it('enables auto Protocol V2 UI coordination so cancelled pre-unlock PIN prompts dismiss cleanly', () => {
      const method = new DeviceTotpGetStatus({
        id: 201,
        type: 'call',
        payload: { method: 'deviceTotpGetStatus', connectId: 'pro2-connect-id' },
      });
      method.init();

      expect(method.protocolV2UiMode).toBe('auto');
      expect(method.protocolV2UiInteraction).toBeUndefined();
    });

    it('rejects unsupported firmware missing TotpCountGet (61800)', async () => {
      const { device } = createMockPro2Device({ supportedMessages: [60200, 60201] });
      const method = new DeviceTotpGetStatus({
        id: 2,
        type: 'call',
        payload: { method: 'deviceTotpGetStatus', connectId: 'pro2-connect-id' },
      });
      method.device = device as any;
      method.init();

      await expect(method.run()).rejects.toMatchObject({
        errorCode: HardwareErrorCode.DeviceNotSupportMethod,
      });
    });
  });

  describe('DeviceTotpImport (TotpImport 61802 -> TotpImportResult 61803)', () => {
    it('chunks 3 accounts into 2-record frames with monotonic batch_id, preserves duplicates, and keeps caller buffers intact', async () => {
      const secretA = new Uint8Array(SECRET_10_A);
      const secretDup = new Uint8Array(SECRET_10_A);
      const secretC = new Uint8Array(SECRET_10_B);
      const importChunks: any[] = [];

      const { device } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'TotpCountGet') {
            return { type: 'TotpCount', message: { total: 47, capacity: 50 } };
          }
          if (type === 'TotpImport') {
            importChunks.push(JSON.parse(JSON.stringify(msg)));
            if (msg.offset === 0) {
              // Non-final staging chunk gets an empty TotpImportResult ACK.
              return { type: 'TotpImportResult', message: {} };
            }
            return {
              type: 'TotpImportResult',
              message: {
                imported_count: 3,
                next_unknown: false,
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 3,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [
            { issuer: 'Google', account: 'work@example.com', secret: secretA },
            { issuer: 'Google', account: 'work@example.com', secret: secretDup },
            {
              issuer: 'GitHub',
              account: 'dev',
              secret: secretC,
              algorithm: 'SHA256',
              digits: 8,
              period: 30,
            },
          ],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(res).toEqual({
        importedCount: 3,
        nextUnknown: false,
        usedCount: 50,
        maxCount: 50,
        batchId: 1,
      });

      expect(importChunks).toHaveLength(2);
      expect(importChunks[0]).toEqual({
        batch_id: 1,
        offset: 0,
        total: 3,
        records: [
          {
            secret: SECRET_HEX_10,
            issuer: 'Google',
            account: 'work@example.com',
            algorithm: TotpAlgorithm.TotpAlgorithm_Sha1,
            digits: 6,
            period_seconds: 30,
          },
          {
            secret: SECRET_HEX_10,
            issuer: 'Google',
            account: 'work@example.com',
            algorithm: TotpAlgorithm.TotpAlgorithm_Sha1,
            digits: 6,
            period_seconds: 30,
          },
        ],
      });
      expect(importChunks[1]).toEqual({
        batch_id: 1,
        offset: 2,
        total: 3,
        records: [
          {
            secret: 'aabbccddee0102030405',
            issuer: 'GitHub',
            account: 'dev',
            algorithm: TotpAlgorithm.TotpAlgorithm_Sha256,
            digits: 8,
            period_seconds: 30,
          },
        ],
      });
      // Caller-owned Uint8Array secret buffers remain intact.
      expect(Array.from(secretA)).toEqual(Array.from(SECRET_10_A));
      expect(Array.from(secretDup)).toEqual(Array.from(SECRET_10_A));
      expect(Array.from(secretC)).toEqual(Array.from(SECRET_10_B));
    });

    it('returns confirmed receipt immediately and reserves the uncertain slot when firmware sets next_unknown = true', async () => {
      let countCalls = 0;
      const { device } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'TotpCountGet') {
            countCalls += 1;
            return {
              type: 'TotpCount',
              message: { total: 10, capacity: 50 },
            };
          }
          if (type === 'TotpImport') {
            return {
              type: 'TotpImportResult',
              message: {
                imported_count: 1,
                next_unknown: true,
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 4,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [
            { issuer: 'A', account: '1@example.com', secret: SECRET_HEX_10 },
            { issuer: 'B', account: '2@example.com', secret: SECRET_HEX_10_ALT },
          ],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      // Must NOT issue a second TotpCountGet after receiving the final TotpImportResult.
      expect(countCalls).toBe(1);
      expect(res).toEqual({
        importedCount: 1,
        nextUnknown: true,
        usedCount: 12,
        maxCount: 50,
        batchId: 1,
      });
    });

    it('blocks 49 + 3 before sending TotpImport (zero accounts staged)', async () => {
      const { device, typedCall, unlockDevice } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'TotpCountGet') {
            return { type: 'TotpCount', message: { total: 49, capacity: 50 } };
          }
          throw new Error(`Should not call ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 5,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [
            { issuer: 'A', account: '1', secret: SECRET_HEX_10 },
            { issuer: 'B', account: '2', secret: SECRET_HEX_10 },
            { issuer: 'C', account: '3', secret: SECRET_HEX_10 },
          ],
        },
      });
      method.device = device as any;
      method.init();

      await expect(method.run()).rejects.toMatchObject({
        params: {
          subcode: TOTP_ERROR_SUBCODE.InsufficientCapacity,
          usedCount: 49,
          maxCount: 50,
          remainingCount: 1,
          requestedCount: 3,
        },
      });
      expect(unlockDevice).not.toHaveBeenCalled();
      expect(typedCall).not.toHaveBeenCalledWith(
        'TotpImport',
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
    });

    it('blocks when device is already at 50/50 capacity', async () => {
      const { device, unlockDevice } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'TotpCountGet') {
            return { type: 'TotpCount', message: { total: 50, capacity: 50 } };
          }
          throw new Error(`Should not call ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 6,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'A', account: '1', secret: SECRET_HEX_10 }],
        },
      });
      method.device = device as any;
      method.init();

      await expect(method.run()).rejects.toMatchObject({
        params: {
          subcode: TOTP_ERROR_SUBCODE.CapacityFull,
          usedCount: 50,
          maxCount: 50,
          remainingCount: 0,
        },
      });
      expect(unlockDevice).not.toHaveBeenCalled();
    });

    it('rejects secrets shorter than 10 bytes and empty account names at init()', () => {
      const shortSecretMethod = new DeviceTotpImport({
        id: 7,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'A', account: 'alice', secret: '1122334455' }],
        },
      });
      expect(() => shortSecretMethod.init()).toThrow('between 10 and 128 bytes');

      const emptyAccountMethod = new DeviceTotpImport({
        id: 8,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'OnlyIssuer', account: '', secret: SECRET_HEX_10 }],
        },
      });
      expect(() => emptyAccountMethod.init()).toThrow('must be a non-empty UTF-8 string');
    });

    it('validates UTF-8 label byte length without global TextEncoder or Buffer (Hermes fallback)', () => {
      const origTextEncoder = globalThis.TextEncoder;
      const origBuffer = globalThis.Buffer;
      try {
        (globalThis as any).TextEncoder = undefined;
        (globalThis as any).Buffer = undefined;

        expect(utf8ByteLength('alice@example.com')).toBe(17);
        expect(utf8ByteLength('café')).toBe(5);
        expect(utf8ByteLength('测试账户')).toBe(12);
        expect(utf8ByteLength('🔐')).toBe(4);
        expect(utf8ByteLength('\ud800')).toBe(3);

        const normalized = normalizeImportAccounts([
          { issuer: '测试Issuer🔐', account: 'café@example.com', secret: SECRET_HEX_10 },
        ]);
        expect(normalized).toHaveLength(1);
        expect(normalized[0].issuer).toBe('测试Issuer🔐');

        // 43 * 3 = 129 UTF-8 bytes > 128-byte limit.
        expect(() =>
          normalizeImportAccounts([
            { issuer: 'Ok', account: '测'.repeat(43), secret: SECRET_HEX_10 },
          ])
        ).toThrow('exceeds 128 bytes');
      } finally {
        (globalThis as any).TextEncoder = origTextEncoder;
        (globalThis as any).Buffer = origBuffer;
      }
    });

    it('keeps batch_id strictly monotonic across recreated Device instances for the same physical device', () => {
      const uniquePath = `usb://pro2-recreate-${Date.now()}`;
      const uniqueDeviceId = `device-id-recreate-${Date.now()}`;
      const deviceA = {
        originalDescriptor: { path: uniquePath },
        getCurrentDeviceId: () => uniqueDeviceId,
      } as any;
      const deviceB = {
        originalDescriptor: { path: uniquePath },
        getCurrentDeviceId: () => uniqueDeviceId,
      } as any;
      const deviceC = {
        originalDescriptor: { path: uniquePath },
      } as any;

      expect(allocateTotpBatchId(deviceA)).toBe(1);
      expect(allocateTotpBatchId(deviceB)).toBe(2);
      expect(allocateTotpBatchId(deviceC)).toBe(3);
    });

    it('enforces main PIN upgrade when device is currently unlocked via attach-to-PIN', async () => {
      const { device, unlockDevice } = createMockPro2Device({
        deviceStatus: { unlocked: true, unlocked_by_attach_to_pin: true },
        unlockResult: { unlocked: true, unlocked_by_attach_to_pin: false },
        typedCallImpl: type => {
          if (type === 'TotpCountGet') {
            return { type: 'TotpCount', message: { total: 3, capacity: 50 } };
          }
          if (type === 'TotpImport') {
            return {
              type: 'TotpImportResult',
              message: { imported_count: 1, next_unknown: false },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 9,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'Google', account: 'a@b.com', secret: SECRET_HEX_10 }],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(unlockDevice).toHaveBeenCalledWith(DeviceSessionPinType.Main, expect.any(Object));
      expect(res.importedCount).toBe(1);
    });
  });

  describe('DeviceTotpExport (TotpExport 61804 -> TotpExportResult 61805)', () => {
    it('paginates 3 records across 2 pages, normalizes string/numeric enum names, and increments shared batch_id', async () => {
      const exportRequests: any[] = [];
      const { device } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'TotpExport') {
            exportRequests.push(msg);
            if (msg.offset === 0) {
              return {
                type: 'TotpExportResult',
                message: {
                  total: 3,
                  records: [
                    {
                      secret: SECRET_HEX_10,
                      issuer: 'GitHub',
                      account: 'alice@example.com',
                      algorithm: 'TotpAlgorithm_Sha256',
                      digits: 8,
                      period_seconds: 30,
                    },
                    {
                      secret: SECRET_HEX_10_ALT,
                      issuer: '',
                      account: 'bob@example.com',
                      algorithm: TotpAlgorithm.TotpAlgorithm_Sha512,
                      digits: 6,
                      period_seconds: 60,
                    },
                  ],
                },
              };
            }
            if (msg.offset === 2) {
              return {
                type: 'TotpExportResult',
                message: {
                  total: 3,
                  records: [
                    {
                      secret: SECRET_HEX_10,
                      issuer: 'Cloudflare',
                      account: 'ops@example.com',
                      algorithm: 'TotpAlgorithm_Sha1',
                      digits: 6,
                      period_seconds: 30,
                    },
                  ],
                },
              };
            }
          }
          if (type === 'TotpCountGet') {
            return { type: 'TotpCount', message: { total: 3, capacity: 50 } };
          }
          if (type === 'TotpImport') {
            return {
              type: 'TotpImportResult',
              message: { imported_count: 1, next_unknown: false },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const exportMethod = new DeviceTotpExport({
        id: 10,
        type: 'call',
        payload: { method: 'deviceTotpExport', connectId: 'pro2-connect-id' },
      });
      exportMethod.device = device as any;
      exportMethod.init();

      const res = await exportMethod.run();
      expect(exportRequests).toEqual([
        { batch_id: 1, offset: 0 },
        { batch_id: 1, offset: 2 },
      ]);
      expect(res).toEqual({
        total: 3,
        batchId: 1,
        accounts: [
          {
            recordId: 0,
            issuer: 'GitHub',
            account: 'alice@example.com',
            secretHex: SECRET_HEX_10,
            algorithm: 'SHA256',
            digits: 8,
            period: 30,
          },
          {
            recordId: 1,
            issuer: '',
            account: 'bob@example.com',
            secretHex: SECRET_HEX_10_ALT,
            algorithm: 'SHA512',
            digits: 6,
            period: 60,
          },
          {
            recordId: 2,
            issuer: 'Cloudflare',
            account: 'ops@example.com',
            secretHex: SECRET_HEX_10,
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
          },
        ],
      });

      // Subsequent TotpImport on the same Device instance must allocate batch_id = 2.
      const importMethod = new DeviceTotpImport({
        id: 11,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'Next', account: 'user', secret: SECRET_HEX_10 }],
        },
      });
      importMethod.device = device as any;
      importMethod.init();
      const importRes = await importMethod.run();
      expect(importRes.batchId).toBe(2);
    });

    it('handles empty TOTP store (total = 0) cleanly in a single round-trip', async () => {
      const { device, typedCall } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'TotpExport') {
            return {
              type: 'TotpExportResult',
              message: {
                total: 0,
                records: [],
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpExport({
        id: 12,
        type: 'call',
        payload: { method: 'deviceTotpExport', connectId: 'pro2-connect-id' },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(res).toEqual({
        total: 0,
        batchId: 1,
        accounts: [],
      });
      expect(typedCall).toHaveBeenCalledWith(
        'TotpExport',
        'TotpExportResult',
        { batch_id: 1, offset: 0 },
        expect.any(Object)
      );
    });
  });

  describe('DeviceTimeSync & DeviceTimeGet (aligned with firmware-pro2 feat/utc_sync)', () => {
    it('sends unix_millisecond on DeviceTimeSync (60470) -> Success and reads DeviceTimeGet (60471) -> DeviceTime (60472)', async () => {
      const { device, typedCall } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTimeSync') {
            expect(msg).toEqual({ unix_millisecond: expect.any(Number) });
            return { type: 'Success', message: {} };
          }
          if (type === 'DeviceTimeGet') {
            return {
              type: 'DeviceTime',
              message: {
                unix_millisecond: '1796200456987',
                last_sync_millisecond: '1796200123999',
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const manualMethod = new DeviceTimeSync({
        id: 13,
        type: 'call',
        payload: {
          method: 'deviceTimeSync',
          connectId: 'pro2-connect-id',
          unixSecond: 1796200123,
          mode: 'manual_confirm',
        },
      });
      manualMethod.device = device as any;
      manualMethod.init();
      // Real firmware-pro2 + bluetooth-firmware-pro2 applies DeviceTimeSync immediately
      // on the BLE coprocessor RTC without a hardware confirmation dialog.
      expect(manualMethod.protocolV2UiMode).toBe('none');
      expect(manualMethod.protocolV2UiInteraction).toBeUndefined();
      const manualRes = await manualMethod.run();
      expect(manualRes).toEqual({
        syncedTimestamp: 1796200123,
        applied: true,
        mode: 'manual_confirm',
      });
      expect(typedCall).toHaveBeenCalledWith(
        'DeviceTimeSync',
        'Success',
        { unix_millisecond: 1_796_200_123_000 },
        expect.any(Object)
      );

      const silentMethod = new DeviceTimeSync({
        id: 14,
        type: 'call',
        payload: {
          method: 'deviceTimeSync',
          connectId: 'pro2-connect-id',
          unixTimestamp: 1796200456,
          mode: 'background_silent',
        },
      });
      silentMethod.device = device as any;
      silentMethod.init();
      expect(silentMethod.protocolV2UiMode).toBe('none');
      const silentRes = await silentMethod.run();
      expect(silentRes).toEqual({
        syncedTimestamp: 1796200456,
        applied: true,
        mode: 'background_silent',
      });

      expect(typedCall).toHaveBeenLastCalledWith(
        'DeviceTimeSync',
        'Success',
        { unix_millisecond: 1_796_200_456_000 },
        expect.any(Object)
      );

      const getTimeMethod = new DeviceTimeGet({
        id: 15,
        type: 'call',
        payload: {
          method: 'deviceTimeGet',
          connectId: 'pro2-connect-id',
        },
      });
      getTimeMethod.device = device as any;
      getTimeMethod.init();
      const timeRes = await getTimeMethod.run();
      expect(timeRes).toEqual({
        unixSecond: 1796200456,
        lastSyncSecond: 1796200123,
        hasSynced: true,
      });
    });

    it('preserves a zero last sync and rejects unsafe DeviceTime values', async () => {
      const message = { unix_millisecond: 1_796_200_456_789, last_sync_millisecond: 0 };
      const { device } = createMockPro2Device({
        typedCallImpl: () => ({ type: 'DeviceTime', message }),
      });
      const method = new DeviceTimeGet({ id: 18, payload: { method: 'deviceTimeGet' } });
      method.device = device as any;
      method.init();
      await expect(method.run()).resolves.toEqual({
        unixSecond: 1_796_200_456,
        lastSyncSecond: 0,
        hasSynced: false,
      });
      message.unix_millisecond = Number.MAX_SAFE_INTEGER + 1;
      await expect(method.run()).rejects.toMatchObject({
        errorCode: HardwareErrorCode.ResponseUnexpectTypeError,
      });
    });

    it('rejects accidental millisecond timestamps on DeviceTimeSync before sending to BLE RTC', () => {
      const { device } = createMockPro2Device();
      const msMethod = new DeviceTimeSync({
        id: 16,
        type: 'call',
        payload: {
          method: 'deviceTimeSync',
          connectId: 'pro2-connect-id',
          unixSecond: 1796200123000,
        },
      });
      msMethod.device = device as any;
      expect(() => msMethod.init()).toThrow(
        'Parameter [unixSecond] must be a positive Unix timestamp in seconds (not milliseconds).'
      );
    });

    it('captures default UTC timestamp at run() time rather than init() time', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      try {
        nowSpy.mockReturnValue(1_796_200_000_000);
        const { device, typedCall } = createMockPro2Device({
          typedCallImpl: type => {
            if (type === 'DeviceTimeSync') {
              return { type: 'Success', message: {} };
            }
            throw new Error(`Unexpected: ${type}`);
          },
        });

        const method = new DeviceTimeSync({
          id: 17,
          type: 'call',
          payload: {
            method: 'deviceTimeSync',
            connectId: 'pro2-connect-id',
          },
        });
        method.device = device as any;
        method.init();

        // Simulate 45s BLE pairing / connection delay between init() and run()
        nowSpy.mockReturnValue(1_796_200_045_678);
        const res = await method.run();
        expect(res.syncedTimestamp).toBe(1_796_200_045);
        expect(typedCall).toHaveBeenCalledWith(
          'DeviceTimeSync',
          'Success',
          { unix_millisecond: 1_796_200_045_678 },
          expect.any(Object)
        );
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  describe('PR review regressions: export timeout budget, preflight-before-PIN, and Node USB cancel', () => {
    it('covers firmware export confirm (120s) + main PIN (180s) + snapshot read in default and max timeout', () => {
      expect(TOTP_EXPORT_AUTH_TIMEOUT_MS).toBeGreaterThanOrEqual(330_000);
      expect(TOTP_MAX_TIMEOUT_MS).toBeGreaterThanOrEqual(TOTP_EXPORT_AUTH_TIMEOUT_MS);
      expect(normalizeTimeoutMs(undefined, TOTP_EXPORT_AUTH_TIMEOUT_MS)).toBe(
        TOTP_EXPORT_AUTH_TIMEOUT_MS
      );
      expect(normalizeTimeoutMs(420_000, TOTP_EXPORT_AUTH_TIMEOUT_MS)).toBe(420_000);
      expect(() =>
        normalizeTimeoutMs(TOTP_MAX_TIMEOUT_MS + 1, TOTP_EXPORT_AUTH_TIMEOUT_MS)
      ).toThrow();
    });

    it('rejects unsupported firmware in preflight before prompting for main PIN on a locked Pro 2', async () => {
      const { device, unlockDevice } = createMockPro2Device({
        supportedMessages: [],
        deviceStatus: { unlocked: false, unlocked_by_attach_to_pin: false },
      });

      const importMethod = new DeviceTotpImport({
        id: 20,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'GitHub', account: 'alice@example.com', secret: SECRET_HEX_10 }],
        },
      });
      importMethod.device = device as any;
      importMethod.init();

      await expect(runMethodWithUnlockPolicy(importMethod, device as any)).rejects.toMatchObject({
        errorCode: HardwareErrorCode.DeviceNotSupportMethod,
      });
      expect(unlockDevice).not.toHaveBeenCalled();

      const exportMethod = new DeviceTotpExport({
        id: 21,
        type: 'call',
        payload: { method: 'deviceTotpExport', connectId: 'pro2-connect-id' },
      });
      exportMethod.device = device as any;
      exportMethod.init();

      await expect(runMethodWithUnlockPolicy(exportMethod, device as any)).rejects.toMatchObject({
        errorCode: HardwareErrorCode.DeviceNotSupportMethod,
      });
      expect(unlockDevice).not.toHaveBeenCalled();
    });

    it('sends Protocol V2 fallback Cancel on node-usb when cancelling an interactive TOTP confirmation', async () => {
      const settingsSpy = jest.spyOn(DataManager, 'getSettings').mockImplementation(((
        key?: any
      ) => {
        if (key === 'env') return 'node-usb';
        return { env: 'node-usb' };
      }) as any);

      try {
        const cancelDevice = jest.fn().mockResolvedValue(undefined);
        const cancel = jest.fn().mockResolvedValue(undefined);
        const fakeDevice = Object.create(Device.prototype);
        fakeDevice.connectionAttempt = 1;
        fakeDevice.hasDeviceAcquire = () => true;
        fakeDevice.isProtocolV2 = () => true;
        fakeDevice.hasOpenProtocolV2UiInteraction = () => true;
        fakeDevice.commands = { cancelDevice, cancel };

        await Device.prototype.interruptionFromUser.call(fakeDevice);

        expect(cancelDevice).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledTimes(1);
      } finally {
        settingsSpy.mockRestore();
      }
    });
  });
});
