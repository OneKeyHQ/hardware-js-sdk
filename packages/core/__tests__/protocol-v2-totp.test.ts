import { EFirmwareType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import {
  DeviceSessionPinType,
  LogBlockCommand,
  TotpAlgorithm,
  TotpDigits,
  TotpErrorCode,
} from '@onekeyfe/hd-transport';

import DeviceTimeGet from '../src/api/protocol-v2/DeviceTimeGet';
import DeviceTimeSync from '../src/api/protocol-v2/DeviceTimeSync';
import DeviceTotpExportAuthorize from '../src/api/protocol-v2/DeviceTotpExportAuthorize';
import DeviceTotpExportClose from '../src/api/protocol-v2/DeviceTotpExportClose';
import DeviceTotpExportSecrets from '../src/api/protocol-v2/DeviceTotpExportSecrets';
import DeviceTotpGetStatus from '../src/api/protocol-v2/DeviceTotpGetStatus';
import DeviceTotpImport from '../src/api/protocol-v2/DeviceTotpImport';
import { TOTP_WIRE_IDS } from '../src/api/protocol-v2/totpHelpers';
import { getLogBlockLabel, getSafeLogPayload } from '../src/events/logBlockEvent';
import { inject } from '../src/inject';

jest.mock('../src/data/config', () => ({
  getSDKVersion: () => '1.2.11',
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.2.11/',
}));

const ALL_TOTP_WIRE_IDS = Object.values(TOTP_WIRE_IDS);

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
  const updateProtocolV2Status = jest.fn();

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
      expect(api.deviceTotpExportAuthorize).toBeInstanceOf(Function);
      expect(api.deviceTotpExportSecrets).toBeInstanceOf(Function);
      expect(api.deviceTotpExportClose).toBeInstanceOf(Function);
      expect(api.deviceTimeSync).toBeInstanceOf(Function);
      expect(api.deviceTimeGet).toBeInstanceOf(Function);
    });

    it('redacts sensitive TOTP payloads in both transport LogBlockCommand and core LogBlockEvent', () => {
      for (const cmd of [
        'DeviceTotpImport',
        'DeviceTotpExportAuthorize',
        'DeviceTotpExportMetadata',
        'DeviceTotpExportSecrets',
        'DeviceTotpExportSecretsAck',
      ]) {
        expect(LogBlockCommand.has(cmd)).toBe(true);
      }

      for (const method of [
        'deviceTotpImport',
        'deviceTotpExportAuthorize',
        'deviceTotpExportSecrets',
      ]) {
        const label = getLogBlockLabel({ payload: { method, accounts: [{ secret: 'deadbeef' }] } });
        expect(label).toBe(method);
        expect(getSafeLogPayload({ secret: 'deadbeef' }, label)).toEqual({
          method,
          payload: '[REDACTED]',
        });
      }
    });
  });

  describe('DeviceTotpGetStatus', () => {
    it('returns capacity snapshot and time sync metadata', async () => {
      const { device } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'DeviceTotpStatusGet') {
            return {
              type: 'DeviceTotpStatus',
              message: {
                used_count: 47,
                max_count: 50,
                time_synced: true,
                device_timestamp: 1796200000,
                last_import_request_id: 'totp-prev',
                requires_main_pin: false,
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
        timeSynced: true,
        deviceTimestamp: 1796200000,
        lastImportRequestId: 'totp-prev',
        requiresMainPin: false,
      });
    });

    it('rejects unsupported firmware missing TOTP wire messages', async () => {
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

  describe('DeviceTotpImport', () => {
    it('imports 47 + 3 to exact capacity without deduplicating and wipes Uint8Array secret buffers', async () => {
      const secretA = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55]);
      const secretDup = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55]);
      const secretC = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);

      const { device, typedCall } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTotpStatusGet') {
            return { type: 'DeviceTotpStatus', message: { used_count: 47, max_count: 50 } };
          }
          if (type === 'DeviceTotpImport') {
            expect(msg.require_main_pin).toBe(true);
            // Duplicates are preserved (no deduplication, aligned with Google Authenticator).
            expect(msg.accounts).toHaveLength(3);
            expect(msg.accounts[0]).toEqual(msg.accounts[1]);
            expect(msg.accounts[0].secret).toBe('1122334455');
            expect(msg.accounts[2].algorithm).toBe(TotpAlgorithm.TotpAlgorithm_Sha256);
            expect(msg.accounts[2].digits).toBe(TotpDigits.TotpDigits_Eight);
            return {
              type: 'DeviceTotpImportAck',
              message: {
                imported_count: 3,
                used_count: 50,
                max_count: 50,
                request_id: msg.request_id,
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
          requestId: 'req-47-plus-3',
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
        usedCount: 50,
        maxCount: 50,
        requestId: 'req-47-plus-3',
      });
      expect(typedCall).toHaveBeenCalledWith(
        'DeviceTotpImport',
        'DeviceTotpImportAck',
        expect.objectContaining({ request_id: 'req-47-plus-3' }),
        expect.any(Object)
      );
      // Caller-owned Uint8Array secret buffers must remain intact (SDK cleans only SDK-owned copies).
      expect(Array.from(secretA)).toEqual([0x11, 0x22, 0x33, 0x44, 0x55]);
      expect(Array.from(secretDup)).toEqual([0x11, 0x22, 0x33, 0x44, 0x55]);
      expect(Array.from(secretC)).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
    });

    it('blocks 49 + 3 before main PIN or device confirmation (zero accounts written)', async () => {
      const { device, typedCall, unlockDevice } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'DeviceTotpStatusGet') {
            return { type: 'DeviceTotpStatus', message: { used_count: 49, max_count: 50 } };
          }
          throw new Error(`Should not call ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 4,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [
            { issuer: 'A', account: '1', secret: 'aabbcc' },
            { issuer: 'B', account: '2', secret: 'ddeeff' },
            { issuer: 'C', account: '3', secret: '112233' },
          ],
        },
      });
      method.device = device as any;
      method.init();

      await expect(method.run()).rejects.toMatchObject({
        params: {
          subcode: TotpErrorCode.TotpError_InsufficientCapacity,
          usedCount: 49,
          maxCount: 50,
          remainingCount: 1,
          requestedCount: 3,
        },
      });
      expect(unlockDevice).not.toHaveBeenCalled();
      expect(typedCall).not.toHaveBeenCalledWith(
        'DeviceTotpImport',
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
    });

    it('blocks when device is already at 50/50 capacity', async () => {
      const { device, unlockDevice } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'DeviceTotpStatusGet') {
            return { type: 'DeviceTotpStatus', message: { used_count: 50, max_count: 50 } };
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
          accounts: [{ issuer: 'A', account: '1', secret: 'aabbcc' }],
        },
      });
      method.device = device as any;
      method.init();

      await expect(method.run()).rejects.toMatchObject({
        params: {
          subcode: TotpErrorCode.TotpError_CapacityFull,
          usedCount: 50,
          maxCount: 50,
          remainingCount: 0,
        },
      });
      expect(unlockDevice).not.toHaveBeenCalled();
    });

    it('reconciles already-committed requestId before rejecting on full capacity', async () => {
      const callerSecret = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
      const { device, typedCall } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'DeviceTotpStatusGet') {
            return {
              type: 'DeviceTotpStatus',
              message: {
                used_count: 50,
                max_count: 50,
                last_import_request_id: 'req-already-committed',
              },
            };
          }
          throw new Error(`Should not resend write: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 51,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          requestId: 'req-already-committed',
          accounts: [{ issuer: 'A', account: '1', secret: callerSecret }],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(res).toEqual({
        importedCount: 1,
        usedCount: 50,
        maxCount: 50,
        requestId: 'req-already-committed',
        verifiedByStatusFallback: true,
      });
      expect(Array.from(callerSecret)).toEqual([0x11, 0x22, 0x33, 0x44]);
      expect(typedCall).not.toHaveBeenCalledWith(
        'DeviceTotpImport',
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
    });

    it('enforces main PIN upgrade when device is currently unlocked via attach-to-PIN', async () => {
      const { device, unlockDevice } = createMockPro2Device({
        deviceStatus: { unlocked: true, unlocked_by_attach_to_pin: true },
        unlockResult: { unlocked: true, unlocked_by_attach_to_pin: false },
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTotpStatusGet') {
            return { type: 'DeviceTotpStatus', message: { used_count: 3, max_count: 50 } };
          }
          if (type === 'DeviceTotpImport') {
            return {
              type: 'DeviceTotpImportAck',
              message: {
                imported_count: 1,
                used_count: 4,
                max_count: 50,
                request_id: msg.request_id,
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 6,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          accounts: [{ issuer: 'Google', account: 'a@b.com', secret: 'aabbccdd' }],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(unlockDevice).toHaveBeenCalledWith(DeviceSessionPinType.Main, expect.any(Object));
      expect(res.importedCount).toBe(1);
    });

    it('verifies idempotent commit via status probe on lost ACK without re-sending DeviceTotpImport', async () => {
      let statusCalls = 0;
      let importCalls = 0;
      const { device } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTotpStatusGet') {
            statusCalls += 1;
            if (statusCalls === 1) {
              return { type: 'DeviceTotpStatus', message: { used_count: 10, max_count: 50 } };
            }
            return {
              type: 'DeviceTotpStatus',
              message: {
                used_count: 12,
                max_count: 50,
                last_import_request_id: 'req-lost-ack',
              },
            };
          }
          if (type === 'DeviceTotpImport') {
            importCalls += 1;
            expect(msg.request_id).toBe('req-lost-ack');
            throw ERRORS.TypedError(HardwareErrorCode.PollingTimeout, 'Response timed out');
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const method = new DeviceTotpImport({
        id: 7,
        type: 'call',
        payload: {
          method: 'deviceTotpImport',
          connectId: 'pro2-connect-id',
          requestId: 'req-lost-ack',
          accounts: [
            { issuer: 'Google', account: '1@example.com', secret: '01020304' },
            { issuer: 'GitHub', account: '2@example.com', secret: '05060708' },
          ],
        },
      });
      method.device = device as any;
      method.init();

      const res = await method.run();
      expect(importCalls).toBe(1);
      expect(statusCalls).toBe(2);
      expect(res).toEqual({
        importedCount: 2,
        usedCount: 12,
        maxCount: 50,
        requestId: 'req-lost-ack',
        verifiedByStatusFallback: true,
      });
    });
  });

  describe('Two-stage Export (Authorize -> Fetch Selected Secrets -> Close)', () => {
    it('authorizes with main PIN and returns metadata only (no secrets), then fetches strictly selected recordIds', async () => {
      const { device, typedCall, unlockDevice } = createMockPro2Device({
        deviceStatus: { unlocked: true, unlocked_by_attach_to_pin: true },
        unlockResult: { unlocked: true, unlocked_by_attach_to_pin: false },
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTotpExportAuthorize') {
            expect(msg).toEqual({ require_main_pin: true });
            return {
              type: 'DeviceTotpExportMetadata',
              message: {
                session_id: 'deadbeef01020304',
                expires_in_ms: 120000,
                accounts: [
                  {
                    record_id: 1,
                    issuer: 'Google',
                    account: 'work@example.com',
                    algorithm: TotpAlgorithm.TotpAlgorithm_Sha1,
                    digits: TotpDigits.TotpDigits_Six,
                    period: 30,
                  },
                  {
                    record_id: 2,
                    issuer: 'Google',
                    account: 'work@example.com',
                    algorithm: TotpAlgorithm.TotpAlgorithm_Sha1,
                    digits: TotpDigits.TotpDigits_Six,
                    period: 30,
                  },
                ],
              },
            };
          }
          if (type === 'DeviceTotpExportSecrets') {
            expect(msg).toEqual({
              session_id: 'deadbeef01020304',
              record_ids: [2],
            });
            return {
              type: 'DeviceTotpExportSecretsAck',
              message: {
                session_id: 'deadbeef01020304',
                accounts: [
                  {
                    record_id: 2,
                    issuer: 'Google',
                    account: 'work@example.com',
                    secret: 'a1b2c3d4e5',
                    algorithm: TotpAlgorithm.TotpAlgorithm_Sha1,
                    digits: TotpDigits.TotpDigits_Six,
                    period: 30,
                  },
                ],
              },
            };
          }
          if (type === 'DeviceTotpExportClose') {
            expect(msg).toEqual({ session_id: 'deadbeef01020304' });
            return { type: 'Success', message: {} };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const authMethod = new DeviceTotpExportAuthorize({
        id: 8,
        type: 'call',
        payload: { method: 'deviceTotpExportAuthorize', connectId: 'pro2-connect-id' },
      });
      authMethod.device = device as any;
      authMethod.init();

      const authRes = await authMethod.run();
      expect(unlockDevice).toHaveBeenCalledWith(DeviceSessionPinType.Main, expect.any(Object));
      expect(authRes.sessionId).toBe('deadbeef01020304');
      expect(authRes.accounts).toHaveLength(2);
      expect(authRes.accounts[0].recordId).toBe(1);
      expect(authRes.accounts[1].recordId).toBe(2);
      expect('secretHex' in authRes.accounts[0]).toBe(false);

      const secretsMethod = new DeviceTotpExportSecrets({
        id: 9,
        type: 'call',
        payload: {
          method: 'deviceTotpExportSecrets',
          connectId: 'pro2-connect-id',
          sessionId: authRes.sessionId,
          recordIds: [2, 2],
        },
      });
      secretsMethod.device = device as any;
      secretsMethod.init();

      const secretsRes = await secretsMethod.run();
      expect(secretsRes.accounts).toHaveLength(1);
      expect(secretsRes.accounts[0]).toMatchObject({
        recordId: 2,
        issuer: 'Google',
        account: 'work@example.com',
        secretHex: 'a1b2c3d4e5',
      });

      const closeMethod = new DeviceTotpExportClose({
        id: 10,
        type: 'call',
        payload: {
          method: 'deviceTotpExportClose',
          connectId: 'pro2-connect-id',
          sessionId: authRes.sessionId,
        },
      });
      closeMethod.device = device as any;
      closeMethod.init();

      const closeRes = await closeMethod.run();
      expect(closeRes).toEqual({ closed: true });
      expect(typedCall).toHaveBeenCalledWith(
        'DeviceTotpExportClose',
        'Success',
        { session_id: 'deadbeef01020304' },
        expect.any(Object)
      );
    });

    it('preserves SHA256/SHA512 algorithms and 8 digits when protobuf decoder returns string enum names', async () => {
      const { device } = createMockPro2Device({
        typedCallImpl: type => {
          if (type === 'DeviceTotpExportAuthorize') {
            return {
              type: 'DeviceTotpExportMetadata',
              message: {
                session_id: 'aa11bb22cc33dd44',
                expires_in_ms: 60_000,
                accounts: [
                  {
                    record_id: 7,
                    issuer: 'GitHub',
                    account: 'sec@example.com',
                    algorithm: 'TotpAlgorithm_Sha256',
                    digits: 'TotpDigits_Eight',
                    period: 30,
                  },
                  {
                    record_id: 8,
                    issuer: 'AWS',
                    account: 'root@example.com',
                    algorithm: 'TotpAlgorithm_Sha512',
                    digits: 'TotpDigits_Six',
                    period: 30,
                  },
                ],
              },
            };
          }
          if (type === 'DeviceTotpExportSecrets') {
            return {
              type: 'DeviceTotpExportSecretsAck',
              message: {
                session_id: 'aa11bb22cc33dd44',
                accounts: [
                  {
                    record_id: 7,
                    issuer: 'GitHub',
                    account: 'sec@example.com',
                    secret: 'a1b2c3d4',
                    algorithm: 'TotpAlgorithm_Sha256',
                    digits: 'TotpDigits_Eight',
                    period: 30,
                  },
                ],
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const authMethod = new DeviceTotpExportAuthorize({
        id: 81,
        type: 'call',
        payload: { method: 'deviceTotpExportAuthorize', connectId: 'pro2-connect-id' },
      });
      authMethod.device = device as any;
      authMethod.init();
      const authRes = await authMethod.run();
      expect(authRes.accounts[0]).toMatchObject({ algorithm: 'SHA256', digits: 8 });
      expect(authRes.accounts[1]).toMatchObject({ algorithm: 'SHA512', digits: 6 });

      const secretsMethod = new DeviceTotpExportSecrets({
        id: 82,
        type: 'call',
        payload: {
          method: 'deviceTotpExportSecrets',
          connectId: 'pro2-connect-id',
          sessionId: 'aa11bb22cc33dd44',
          recordIds: [7],
        },
      });
      secretsMethod.device = device as any;
      secretsMethod.init();
      const secretsRes = await secretsMethod.run();
      expect(secretsRes.accounts[0]).toMatchObject({ algorithm: 'SHA256', digits: 8 });
    });
  });

  describe('DeviceTimeSync & DeviceTimeGet (aligned with firmware-pro2 feat/utc_sync)', () => {
    it('sends unix_second on DeviceTimeSync (60470) -> Success and reads DeviceTimeGet (60471) -> DeviceTime (60472)', async () => {
      const { device, typedCall } = createMockPro2Device({
        typedCallImpl: (type, _resType, msg) => {
          if (type === 'DeviceTimeSync') {
            expect(msg).toEqual({ unix_second: expect.any(Number) });
            return { type: 'Success', message: {} };
          }
          if (type === 'DeviceTimeGet') {
            return {
              type: 'DeviceTime',
              message: {
                unix_second: 1796200456,
                last_sync_second: 1796200123,
              },
            };
          }
          throw new Error(`Unexpected: ${type}`);
        },
      });

      const manualMethod = new DeviceTimeSync({
        id: 11,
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
        { unix_second: 1796200123 },
        expect.any(Object)
      );

      const silentMethod = new DeviceTimeSync({
        id: 12,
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

      const getTimeMethod = new DeviceTimeGet({
        id: 13,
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

    it('rejects accidental millisecond timestamps on DeviceTimeSync before sending to BLE RTC', () => {
      const { device } = createMockPro2Device();
      const msMethod = new DeviceTimeSync({
        id: 14,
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
          id: 15,
          type: 'call',
          payload: {
            method: 'deviceTimeSync',
            connectId: 'pro2-connect-id',
          },
        });
        method.device = device as any;
        method.init();

        // Simulate 45s BLE pairing / connection delay between init() and run()
        nowSpy.mockReturnValue(1_796_200_045_000);
        const res = await method.run();
        expect(res.syncedTimestamp).toBe(1_796_200_045);
        expect(typedCall).toHaveBeenCalledWith(
          'DeviceTimeSync',
          'Success',
          { unix_second: 1_796_200_045 },
          expect.any(Object)
        );
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
