import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceErrorCode, DeviceSessionErrorCode } from '@onekeyfe/hd-transport';

import { DataManager } from '../src/data-manager';
import TransportManager from '../src/data-manager/TransportManager';
import { Device } from '../src/device/Device';
import { DeviceCommands } from '../src/device/DeviceCommands';
import { DEVICE } from '../src/events';
import { LoggerNames, getLogger } from '../src/utils';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

const createCommands = () => {
  const commands = Object.create(DeviceCommands.prototype) as DeviceCommands;
  commands.device = {
    clearCancelableAction: jest.fn(),
    isProtocolV2: jest.fn(() => true),
  } as any;
  return commands;
};

describe('DeviceCommands failure mapping', () => {
  it.each(['File already exists', 'NFT already exists'])(
    'maps duplicate file response "%s" to FileAlreadyExists',
    async message => {
      const commands = createCommands();
      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: { code: 'Failure_DataError', message },
          } as any,
          'NFTUpdate'
        )
      ).rejects.toMatchObject({ errorCode: HardwareErrorCode.FileAlreadyExists });
    }
  );

  it.each([
    // Touch and Pro under strict safety checks; Classic 1S adds a trailing period.
    ['Forbidden key path', HardwareErrorCode.ForbiddenKeyPath],
    ['Forbidden key path.', HardwareErrorCode.ForbiddenKeyPath],
    // Touch and Pro on Monero's Cake path.
    ['Non-hardened paths unsupported on Ed25519', HardwareErrorCode.DeviceNotSupportPath],
    // Classic 1S on a path off the chain's pattern.
    ['Invalid path', HardwareErrorCode.DeviceNotSupportPath],
    // Wording varies in case across firmware.
    ['forbidden key path', HardwareErrorCode.ForbiddenKeyPath],
    ['Invalid Path', HardwareErrorCode.DeviceNotSupportPath],
    ['invalid path', HardwareErrorCode.DeviceNotSupportPath],
  ])('maps path refusal "%s" to its own code', async (message, errorCode) => {
    const commands = createCommands();
    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: { code: 'Failure_DataError', message },
        } as any,
        'MoneroGetAddress'
      )
    ).rejects.toMatchObject({ errorCode, message });
  });

  it('logs passphrase request and canonical response without exposing the passphrase', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    const coreLog = getLogger(LoggerNames.Core);
    log.messages.length = 0;
    coreLog.messages.length = 0;
    commands.mainId = 'main-id';
    commands.transport = {
      call: jest.fn().mockResolvedValue({
        type: 'Success',
        message: {
          message: 'Passphrase accepted',
        },
      }),
    } as any;

    await expect(
      commands._commonCall('DeviceSessionAskPassphrase', {
        passphrase: 'hidden-wallet-secret',
        on_device: false,
      })
    ).resolves.toMatchObject({ type: 'Success' });

    expect(log.messages.at(-2)?.message).toEqual([
      '[DeviceCommands] [call] Sending',
      'DeviceSessionAskPassphrase',
      {
        passphrase: '[REDACTED]',
        on_device: false,
      },
    ]);
    expect(log.messages.at(-1)?.message).toEqual([
      '_filterCommonTypes: ',
      {
        request: 'DeviceSessionAskPassphrase',
        response: {
          type: 'Success',
          message: {
            message: 'Passphrase accepted',
          },
        },
      },
    ]);
    expect(
      coreLog.messages.some(entry => entry.message[0] === '[DeviceCommands] [call] Received')
    ).toBe(false);
    expect(JSON.stringify([...log.messages, ...coreLog.messages])).not.toContain(
      'hidden-wallet-secret'
    );
  });

  it('redacts passphrases from transport errors logged through Core', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    const coreLog = getLogger(LoggerNames.Core);
    log.messages.length = 0;
    coreLog.messages.length = 0;
    const transportError = Object.assign(new Error('transport failed'), {
      response: {
        data: {
          passphrase: 'hidden-wallet-secret',
        },
      },
    });
    commands.mainId = 'main-id';
    commands.transport = {
      call: jest.fn().mockRejectedValue(transportError),
    } as any;

    await expect(
      commands._commonCall('DeviceSessionAskPassphrase', {
        passphrase: 'hidden-wallet-secret',
        on_device: false,
      })
    ).rejects.toBe(transportError);

    expect(coreLog.messages.at(-1)?.message).toEqual([
      '[DeviceCommands] [call] Received error',
      {
        request: 'DeviceSessionAskPassphrase',
        errorCode: undefined,
        response: {
          passphrase: '[REDACTED]',
        },
      },
    ]);
    expect(JSON.stringify([...log.messages, ...coreLog.messages])).not.toContain(
      'hidden-wallet-secret'
    );
  });

  it('logs canonical DeviceStatus response fields without exposing the device ID', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    log.messages.length = 0;
    commands.mainId = 'main-id';
    commands.transport = {
      call: jest.fn().mockResolvedValue({
        type: 'DeviceStatus',
        message: {
          device_id: 'sensitive-device-id',
          unlocked: true,
          init_states: true,
          backup_required: false,
          passphrase_enabled: true,
          attach_to_pin_enabled: false,
          unlocked_by_attach_to_pin: false,
        },
      }),
    } as any;

    await expect(commands._commonCall('DeviceStatusGet', {})).resolves.toMatchObject({
      type: 'DeviceStatus',
    });

    const receivedLog = log.messages.at(-1)?.message;
    expect(receivedLog).toEqual([
      '_filterCommonTypes: ',
      {
        request: 'DeviceStatusGet',
        response: {
          type: 'DeviceStatus',
          message: {
            device_id: '[REDACTED]',
            unlocked: true,
            init_states: true,
            backup_required: false,
            passphrase_enabled: true,
            attach_to_pin_enabled: false,
            unlocked_by_attach_to_pin: false,
          },
        },
      },
    ]);
    expect(JSON.stringify(receivedLog)).not.toContain('sensitive-device-id');
  });

  it('does not log DeviceSessionGet response secrets', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    log.messages.length = 0;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'DeviceSession',
          message: {
            session_id: 'secret-session-id',
            btc_test_address: 'secret-wallet-address',
          },
        } as any,
        'DeviceSessionGet'
      )
    ).resolves.toMatchObject({ type: 'DeviceSession' });

    expect(JSON.stringify(log.messages)).not.toContain('secret-session-id');
    expect(JSON.stringify(log.messages)).not.toContain('secret-wallet-address');
  });

  it('redacts TOTP secrets, account labels, and issuers from DeviceCommands logs on import, export, and errors', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    const coreLog = getLogger(LoggerNames.Core);
    log.messages.length = 0;
    coreLog.messages.length = 0;
    commands.mainId = 'main-id';
    commands.transport = {
      call: jest
        .fn()
        .mockResolvedValueOnce({
          type: 'TotpImportResult',
          message: {
            imported_count: 1,
            next_unknown: false,
          },
        })
        .mockResolvedValueOnce({
          type: 'TotpExportResult',
          message: {
            total: 1,
            records: [
              {
                secret: 'deadbeef001122334455',
                issuer: 'PrivateCorpSSO',
                account: 'ceo@privatecorp.example',
                algorithm: 'TotpAlgorithm_Sha1',
                digits: 6,
                period_seconds: 30,
              },
            ],
          },
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('transport error'), {
            response: {
              data: {
                secret: 'cafebabe998877665544',
                issuer: 'SecretIssuerErr',
                account: 'err-user@privatecorp.example',
              },
            },
          })
        ),
    } as any;

    await expect(
      commands._commonCall('TotpImport', {
        batch_id: 1,
        offset: 0,
        total: 1,
        records: [
          {
            secret: '112233445566778899aa',
            issuer: 'ImportIssuerSecret',
            account: 'import-alice@privatecorp.example',
            algorithm: 1,
            digits: 6,
            period_seconds: 30,
          },
        ],
      })
    ).resolves.toMatchObject({ type: 'TotpImportResult' });

    await expect(
      commands._commonCall('TotpExport', {
        batch_id: 2,
        offset: 0,
      })
    ).resolves.toMatchObject({ type: 'TotpExportResult' });

    await expect(
      commands._commonCall('TotpExport', {
        batch_id: 3,
        offset: 0,
      })
    ).rejects.toThrow('transport error');

    const serializedLogs = JSON.stringify([...log.messages, ...coreLog.messages]);
    for (const sensitive of [
      '112233445566778899aa',
      'ImportIssuerSecret',
      'import-alice@privatecorp.example',
      'deadbeef001122334455',
      'PrivateCorpSSO',
      'ceo@privatecorp.example',
      'cafebabe998877665544',
      'SecretIssuerErr',
      'err-user@privatecorp.example',
    ]) {
      expect(serializedLogs).not.toContain(sensitive);
    }
  });

  it('logs the sanitized DeviceInfo response payload', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    log.messages.length = 0;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'DeviceInfo',
          message: {
            protocol_version: 2,
            hw: {
              Device_type: 7,
              hardware_version: '1.0.0',
            },
            main_mcu: {
              application: {
                version: '5.0.0',
                build_id: '20260811',
                hash: 'firmware-hash',
              },
            },
          },
        } as any,
        'DeviceInfoGet'
      )
    ).resolves.toMatchObject({ type: 'DeviceInfo' });

    expect(log.messages.at(-1)?.message).toEqual([
      '_filterCommonTypes: ',
      {
        request: 'DeviceInfoGet',
        response: {
          type: 'DeviceInfo',
          message: {
            protocol_version: 2,
            hw: {
              Device_type: 7,
              hardware_version: '1.0.0',
            },
            main_mcu: {
              application: {
                version: '5.0.0',
                build_id: '20260811',
                hash: 'firmware-hash',
              },
            },
          },
        },
      },
    ]);
  });

  it('logs the sanitized DeviceFirmwareUpdateStatus response payload', async () => {
    const commands = createCommands();
    const log = getLogger(LoggerNames.DeviceCommands);
    log.messages.length = 0;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'DeviceFirmwareUpdateStatus',
          message: {
            records: [
              {
                target_id: 4,
                status: 2,
                payload_version: 0x010203,
                path: 'vol0:/application_p1.bin',
              },
            ],
          },
        } as any,
        'DeviceFirmwareUpdateStatusGet'
      )
    ).resolves.toMatchObject({ type: 'DeviceFirmwareUpdateStatus' });

    expect(log.messages.at(-1)?.message).toEqual([
      '_filterCommonTypes: ',
      {
        request: 'DeviceFirmwareUpdateStatusGet',
        response: {
          type: 'DeviceFirmwareUpdateStatus',
          message: {
            records: [
              {
                target_id: 4,
                status: 2,
                payload_version: 0x010203,
                path: 'vol0:/application_p1.bin',
              },
            ],
          },
        },
      },
    ]);
  });

  it.each(['Failure_ProcessError', 5])(
    'maps USB-priority link disabled to public BLE error 723 for code %s',
    async code => {
      const commands = createCommands();

      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: {
              code,
              message: ' link disabled ',
            },
          } as any,
          'DeviceInfo'
        )
      ).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleUnavailableWhileUsbConnected,
        params: {
          failureCode: code,
          firmwareMessage: ' link disabled ',
        },
      });
    }
  );

  it('maps an invalid DeviceSessionGet resume to WalletSessionInvalid', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 2,
            message: 'Invalid session',
          },
        } as any,
        'DeviceSessionGet'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.WalletSessionInvalid,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: 2,
        firmwareMessage: 'Invalid session',
      },
    });
  });

  it('maps wallet-session user cancellation to ActionCancelled', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 1,
            message: 'Cancelled on device',
          },
        } as any,
        'DeviceSessionAskPassphrase'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.ActionCancelled,
    });
  });

  it.each([
    [3, HardwareErrorCode.DeviceCheckUnlockTypeError],
    [4, HardwareErrorCode.DeviceNotOpenedPassphrase],
  ])('maps wallet-session subcode %s to its canonical wallet error', async (subcode, code) => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: { code: 'Failure_ProcessError', subcode, message: 'Session selection failed' },
        } as any,
        'DeviceSessionAskPin'
      )
    ).rejects.toMatchObject({ errorCode: code });
  });

  it.each([
    ['DeviceSessionGet', 5, 'Another flow in progress'],
    ['DeviceSessionAskPin', 0, 'Busy'],
  ])('maps %s firmware busy failures to DeviceBusy', async (callType, subcode, message) => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: { code: 'Failure_ProcessError', subcode, message },
        } as any,
        callType
      )
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.DeviceBusy });
  });

  it('maps commands rejected during a Protocol V2 firmware update to DeviceBusy', async () => {
    const commands = createCommands();
    const message = 'Requested command not allowed while a firmware update is in progress';

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: { code: 'Failure_ProcessError', message },
        } as any,
        'ProtocolInfoRequest'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
      params: {
        failureCode: 'Failure_ProcessError',
        firmwareMessage: message,
      },
    });
  });

  it('maps the current AskPin passphrase-disabled response without relying on a subcode', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 0,
            message: 'Passphrase disabled',
          },
        } as any,
        'DeviceSessionAskPin'
      )
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.DeviceNotOpenedPassphrase });
  });

  it('rejects the Pro2 bootloader DeviceStatusGet unsupported response', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_InvalidMessage',
            message: 'Handler not registered',
          },
        } as any,
        'DeviceStatusGet'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
      message: 'Failure_InvalidMessage,Handler not registered',
    });
  });

  it('maps Protocol V2 DeviceLocked failure to a structured hardware error', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 9,
            message: 'Device locked',
          },
        } as any,
        'DeviceSettingsPageShow'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceLocked,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: 9,
        firmwareMessage: 'Device locked',
      },
    });
  });

  it('maps Protocol V2 action-cancelled subcode to the canonical cancellation error', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 3,
            message: 'Cancelled on device',
          },
        } as any,
        'DeviceSettingsSet'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.ActionCancelled,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: 3,
        firmwareMessage: 'Cancelled on device',
      },
    });
  });

  it.each(['Cancelled on device', 'Confirm dismissed', 'Update cancelled'])(
    'maps legacy Protocol V2 cancellation message "%s" without a subcode',
    async message => {
      const commands = createCommands();

      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: {
              code: 'Failure_ProcessError',
              message,
            },
          } as any,
          'DeviceSettingsSet'
        )
      ).rejects.toMatchObject({
        errorCode: HardwareErrorCode.ActionCancelled,
        params: {
          failureCode: 'Failure_ProcessError',
          firmwareMessage: message,
        },
      });
    }
  );

  it.each(['SignTx', 'EthereumSignTypedDataOneKey', 'SolanaSignTx', 'GetAddress'] as const)(
    'does not treat domain-ambiguous Protocol V2 subcode 1 for %s as cancellation',
    async callType => {
      const commands = createCommands();

      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: {
              code: 'Failure_ProcessError',
              subcode: 1,
              message: 'Domain-specific failure',
            },
          } as any,
          callType
        )
      ).rejects.toMatchObject({
        errorCode: HardwareErrorCode.RuntimeError,
      });
    }
  );

  it('maps the Protocol V2 seed-session busy response to DeviceBusy', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: DeviceSessionErrorCode.DeviceSessionError_UserCancelled,
            message: 'PIN cancelled',
          },
        } as any,
        'SignTx'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: DeviceSessionErrorCode.DeviceSessionError_UserCancelled,
        firmwareMessage: 'PIN cancelled',
      },
    });
  });

  it('keeps the same Protocol V2 response as ActionCancelled for DeviceSession calls', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: DeviceSessionErrorCode.DeviceSessionError_UserCancelled,
            message: 'PIN cancelled',
          },
        } as any,
        'DeviceSessionAskPin'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.ActionCancelled,
    });
  });

  it('does not use the legacy cancellation-message fallback for Protocol V1', async () => {
    const commands = createCommands();
    (commands.device.isProtocolV2 as jest.Mock).mockReturnValue(false);

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 1,
            message: 'Cancelled on device',
          },
        } as any,
        'ApplySettings'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
    });
  });

  it('maps the DeviceError subcode 1 exception to DeviceBusy', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 1,
            message: 'Another process error',
          },
        } as any,
        'DeviceSettingsPageShow'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: 1,
        firmwareMessage: 'Another process error',
      },
    });
  });

  it.each(['Device locked', 'Device is locked'])(
    'maps legacy Protocol V2 locked message "%s" without a subcode',
    async message => {
      const commands = createCommands();

      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: {
              code: 'Failure_ProcessError',
              message,
            },
          } as any,
          'PortfolioUpdate'
        )
      ).rejects.toMatchObject({
        errorCode: HardwareErrorCode.DeviceLocked,
        params: {
          failureCode: 'Failure_ProcessError',
          firmwareMessage: message,
        },
      });
    }
  );

  it('does not use the legacy locked-message fallback for Protocol V1', async () => {
    const commands = createCommands();
    (commands.device.isProtocolV2 as jest.Mock).mockReturnValue(false);

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            message: 'Device is locked',
          },
        } as any,
        'ApplySettings'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
    });
  });

  it.each([
    ['ButtonAck', 'Not in Ethereum signing mode'],
    ['PinMatrixAck', 'Not in Conflux signing mode'],
  ])('keeps %s unexpected message "%s" as firmware runtime error', async (callType, message) => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_UnexpectedMessage',
            message,
          },
        } as any,
        callType as any
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
      message: `Failure_UnexpectedMessage,${message}`,
    });
  });

  it('keeps the existing NotInSigningMode mapping', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_UnexpectedMessage',
            message: 'Not in Signing mode',
          },
        } as any,
        'ButtonAck'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.NotInSigningMode,
    });
  });

  it('keeps the existing unexpected passphrase mapping', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_UnexpectedMessage',
            message: 'Unexpected message',
          },
        } as any,
        'PassphraseAck'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.UnexpectPassphrase,
    });
  });

  it('keeps non signing unexpected messages as runtime errors', async () => {
    const commands = createCommands();

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_UnexpectedMessage',
            message: 'Not in Reset mode',
          },
        } as any,
        'ButtonAck'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
      message: 'Failure_UnexpectedMessage,Not in Reset mode',
    });
  });
});

describe('DeviceCommands Protocol V2 interactive response compatibility', () => {
  it('auto-acks Pro2 ButtonRequest and registers Cancel instead of Initialize', async () => {
    const commands = createCommands();
    const emit = jest.fn();
    const cancelDevice = jest.spyOn(commands, 'cancelDevice').mockResolvedValue(undefined);
    const cancelDeviceOnOneKeyDevice = jest
      .spyOn(commands, 'cancelDeviceOnOneKeyDevice')
      .mockResolvedValue(undefined);
    const commonCall = jest.fn().mockResolvedValue({
      type: 'Success',
      message: {},
    });
    const setCancelableAction = jest.fn();
    commands.device = {
      ...commands.device,
      getCurrentDeviceType: jest.fn(() => 'pro2'),
      setCancelableAction,
      emit,
      listenerCount: jest.fn(() => 0),
    } as any;
    commands._commonCall = commonCall as any;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'ButtonRequest',
          message: { code: 'ButtonRequest_PinEntry' },
        } as any,
        'GetAddress'
      )
    ).resolves.toMatchObject({ type: 'Success' });

    expect(emit).toHaveBeenCalledWith(
      DEVICE.BUTTON,
      commands.device,
      expect.objectContaining({ code: 'ButtonRequest_PinEntry' })
    );
    expect(commonCall).toHaveBeenCalledWith('ButtonAck', {}, undefined);
    await setCancelableAction.mock.calls[0][0]();
    expect(cancelDevice).toHaveBeenCalledTimes(1);
    expect(cancelDeviceOnOneKeyDevice).not.toHaveBeenCalled();
  });

  it('rejects PassphraseRequest when the Pro2 UI listener is not registered', async () => {
    const commands = createCommands();
    commands.device = {
      ...commands.device,
      listenerCount: jest.fn(() => 0),
    } as any;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'PassphraseRequest',
          message: { exists_attach_pin_user: true },
        } as any,
        'GetAddress'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
      message: '_promptPassphrase: Passphrase callback not configured',
    });
  });

  it('rejects PinMatrixRequest when the Pro2 UI listener is not registered', async () => {
    const commands = createCommands();
    commands.device = {
      ...commands.device,
      instanceId: 'pro2-test-device',
      listenerCount: jest.fn(() => 0),
    } as any;

    await expect(
      commands._filterCommonTypes(
        {
          type: 'PinMatrixRequest',
          message: { type: 'PinMatrixRequestType_Current' },
        } as any,
        'GetAddress'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
    });
  });
});

describe('DeviceCommands Protocol V2 session busy retry', () => {
  const busy = {
    type: 'Failure',
    message: {
      code: 'Failure_ProcessError',
      subcode: DeviceSessionErrorCode.DeviceSessionError_Busy,
      message: 'Another flow in progress',
    },
  } as const;
  const success = { type: 'Success', message: {} } as const;
  const flushCalls = () =>
    new Promise<void>(resolve => {
      setImmediate(resolve);
    });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['performance', 'setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const setup = () => {
    const commands = createCommands();
    commands.device.wasInterruptedByUser = jest.fn(() => false);
    commands.mainId = 'main-id';
    const call = jest.fn();
    commands.transport = { call } as DeviceCommands['transport'];
    return { commands, call };
  };

  it.each(['DeviceSessionGet', 'DeviceSessionAskPin', 'DeviceSessionAskPassphrase'] as const)(
    'retries %s busy responses at 100 ms intervals without matching their message',
    async request => {
      const { commands, call } = setup();
      const response =
        request === 'DeviceSessionGet' ? { type: 'DeviceSession' as const, message: {} } : success;
      call
        .mockResolvedValueOnce(busy)
        .mockResolvedValueOnce({
          type: 'Failure',
          message: { ...busy.message, message: 'Passphrase entry busy' },
        })
        .mockResolvedValueOnce({
          type: 'Failure',
          message: { ...busy.message, message: 'Passphrase confirm busy' },
        })
        .mockResolvedValue(response);
      const payload = request === 'DeviceSessionAskPassphrase' ? { on_device: true } : {};
      const result = commands.typedCall(request, response.type, payload).catch(error => error);
      await flushCalls();

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        jest.advanceTimersByTime(99);
        await flushCalls();
        expect(call).toHaveBeenCalledTimes(attempt);
        jest.advanceTimersByTime(1);
        await flushCalls();
        expect(call).toHaveBeenCalledTimes(attempt + 1);
      }

      await expect(result).resolves.toEqual(response);
      expect(call.mock.calls).toEqual(
        Array.from({ length: 4 }, () => [
          commands.mainId,
          request,
          payload,
          { expectedTypes: [response.type] },
        ])
      );
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  it('preserves the final busy error after three retries', async () => {
    const { commands, call } = setup();
    call.mockResolvedValue(busy);
    const result = commands.typedCall('DeviceSessionGet', 'DeviceSession').catch(error => error);
    await flushCalls();
    for (let retry = 0; retry < 3; retry += 1) {
      jest.advanceTimersByTime(100);
      await flushCalls();
    }

    expect(call).toHaveBeenCalledTimes(4);
    await expect(result).resolves.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
      params: {
        failureCode: 'Failure_ProcessError',
        subcode: DeviceSessionErrorCode.DeviceSessionError_Busy,
        firmwareMessage: 'Another flow in progress',
      },
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not delay a successful session request', async () => {
    const { commands, call } = setup();
    call.mockResolvedValue(success);
    await expect(commands.typedCall('DeviceSessionAskPin', 'Success')).resolves.toEqual(success);
    expect(call).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['DeviceSessionAskPin', 'Failure_ProcessError', 0],
    [
      'DeviceSessionGet',
      'Failure_ProcessError',
      DeviceSessionErrorCode.DeviceSessionError_InvalidSession,
    ],
    [
      'DeviceSessionAskPassphrase',
      'Failure_ProcessError',
      DeviceSessionErrorCode.DeviceSessionError_UserCancelled,
    ],
    ['DeviceSessionGet', 'Failure_DataError', DeviceSessionErrorCode.DeviceSessionError_Busy],
    ['DeviceSettingsSet', 'Failure_ProcessError', 5],
    ['EthereumSignTx', 'Failure_ProcessError', 5],
  ] as const)('does not retry %s with %s subcode %s', async (request, code, subcode) => {
    const { commands, call } = setup();
    call.mockResolvedValue({ type: 'Failure', message: { code, subcode, message: 'Busy' } });
    await expect(commands.typedCall(request, 'Success')).rejects.toBeInstanceOf(Error);
    expect(call).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not retry Protocol V1 busy responses', async () => {
    const { commands, call } = setup();
    commands.device.isProtocolV2 = () => false;
    call.mockResolvedValue(busy);
    await expect(commands.typedCall('DeviceSessionGet', 'DeviceSession')).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops retrying when the next attempt fails at the transport layer', async () => {
    const { commands, call } = setup();
    const error = ERRORS.TypedError(HardwareErrorCode.BridgeDeviceDisconnected);
    call.mockResolvedValueOnce(busy).mockRejectedValue(error);
    const result = commands.typedCall('DeviceSessionGet', 'DeviceSession').catch(err => err);
    await flushCalls();
    jest.advanceTimersByTime(100);
    await flushCalls();
    await expect(result).resolves.toBe(error);
    expect(call).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('caps busy retry backoff by deadlineAt and stops retrying once expired', async () => {
    const { commands, call } = setup();
    const deadlineAt = Date.now() + 50;
    call.mockResolvedValue(busy);
    const result = commands
      .typedCall('DeviceSessionAskPin', 'Success', {}, { timeoutMs: 50, deadlineAt })
      .catch(err => err);
    await flushCalls();
    expect(call).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(49);
    await flushCalls();
    jest.advanceTimersByTime(1);
    await flushCalls();

    await expect(result).resolves.toMatchObject({
      errorCode: HardwareErrorCode.BleTimeoutError,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops a superseded retry when a React Native run reuses the commands', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const call = jest.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    call.mockResolvedValue(success);
    const cancel = jest.fn();
    jest.spyOn(TransportManager, 'getTransport').mockReturnValue({
      call,
      cancel,
    } as DeviceCommands['transport']);
    const device = Device.fromDescriptor({
      id: 'ble-device',
      path: 'ble-device',
      name: 'OneKey Test',
      debug: false,
      commType: 'ble',
      protocolType: 'V2',
    });
    const commands = new DeviceCommands(device, 'ble-device');
    device.commands = commands;
    const release = jest.spyOn(device, 'release');
    const continued = jest.fn();
    let staleCallResult: Promise<unknown> | undefined;
    const staleRun = device
      .run(
        async () => {
          const operation = commands.typedCall('DeviceSessionAskPassphrase', 'Success', {
            on_device: true,
          });
          staleCallResult = operation.catch(error => error);
          await operation;
          continued();
        },
        { keepSession: true }
      )
      .catch(error => error);
    await flushCalls();

    const nextRun = device.run(
      async () => {
        await commands.typedCall('DeviceSessionAskPin', 'Success');
      },
      { keepSession: true }
    );
    await flushCalls();
    expect(device.commands).toBe(commands);
    expect(commands.disposed).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(100);
    await flushCalls();

    await expect(staleRun).resolves.toMatchObject({
      errorCode: HardwareErrorCode.DeviceInterruptedFromOutside,
    });
    await expect(staleCallResult).resolves.toMatchObject({
      errorCode: HardwareErrorCode.RuntimeError,
    });
    await expect(nextRun).resolves.toBeUndefined();
    expect(call.mock.calls.map(([, request]) => request)).toEqual([
      'DeviceSessionAskPassphrase',
      'DeviceSessionAskPin',
      'DeviceSessionAskPin',
    ]);
    expect(continued).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['cancelled', 'disposed'] as const)(
    'does not resend when %s during backoff',
    async state => {
      const { commands, call } = setup();
      call.mockResolvedValueOnce(busy).mockResolvedValue(success);
      const result = commands.typedCall('DeviceSessionAskPin', 'Success').catch(error => error);
      await flushCalls();
      if (state === 'cancelled') {
        commands.device.wasInterruptedByUser = () => true;
      } else {
        commands.disposed = true;
      }
      jest.advanceTimersByTime(100);
      await flushCalls();

      await expect(result).resolves.toMatchObject({
        errorCode:
          state === 'cancelled'
            ? HardwareErrorCode.DeviceInterruptedFromUser
            : HardwareErrorCode.RuntimeError,
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    }
  );
});

describe('DeviceCommands cancellation', () => {
  it('stops waiting after the bounded cancellation timeout', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    try {
      const commands = createCommands();
      commands.disposed = false;
      commands.mainId = 'main-id';
      commands.callPromise = new Promise(() => {});
      const disconnect = jest.fn().mockResolvedValue(undefined);
      commands.transport = {
        name: 'ReactNativeBleTransport',
        disconnect,
      } as any;
      const dispose = jest.fn().mockResolvedValue(undefined);
      commands.dispose = dispose;

      const cancellation = commands.cancel();
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();

      await expect(cancellation).resolves.toBeUndefined();
      expect(dispose).toHaveBeenCalledWith(true);
      expect(disconnect).toHaveBeenCalledWith('main-id');
      expect(commands.callPromise).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips transport.cancel on dispose(false) and scopes dispose(true) to mainId', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'getTransport').mockReturnValue({
      cancel,
    } as unknown as DeviceCommands['transport']);
    const device = Device.fromDescriptor({
      id: 'device-a',
      path: 'device-a',
      name: 'OneKey Pro 2',
      debug: false,
      commType: 'ble',
      protocolType: 'V2',
    });

    const commandsA = new DeviceCommands(device, 'device-a');
    await commandsA.dispose(false);
    expect(commandsA.disposed).toBe(true);
    expect(cancel).not.toHaveBeenCalled();

    const commandsB = new DeviceCommands(device, 'device-b');
    await commandsB.dispose(true);
    expect(commandsB.disposed).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('device-b');
  });

  it('does not call transport.cancel during normal Device.release()', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    const cancel = jest.fn().mockResolvedValue(undefined);
    jest.spyOn(TransportManager, 'getTransport').mockReturnValue({
      cancel,
    } as unknown as DeviceCommands['transport']);
    const device = Device.fromDescriptor({
      id: 'device-a',
      path: 'device-a',
      name: 'OneKey Pro 2',
      debug: false,
      commType: 'ble',
      protocolType: 'V2',
    });
    device.mainId = 'device-a';
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    const release = jest.fn().mockResolvedValue(true);
    device.deviceConnector = { release, disconnect: jest.fn() } as never;
    const commands = new DeviceCommands(device, 'device-a');
    device.commands = commands;

    await device.release();

    expect(commands.disposed).toBe(true);
    expect(release).toHaveBeenCalledWith('device-a', false, false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels an in-flight call on its own session during Device.release()', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);
    let rejectCall: ((error: unknown) => void) | undefined;
    const call = jest.fn(
      () =>
        new Promise((_, reject) => {
          rejectCall = reject;
        })
    );
    const cancel = jest.fn(() => {
      rejectCall?.(new Error('cancelled'));
      return Promise.resolve();
    });
    jest.spyOn(TransportManager, 'getTransport').mockReturnValue({
      call,
      cancel,
    } as unknown as DeviceCommands['transport']);
    const device = Device.fromDescriptor({
      id: 'device-a',
      path: 'device-a',
      name: 'OneKey Pro 2',
      debug: false,
      commType: 'ble',
      protocolType: 'V2',
    });
    device.mainId = 'device-a';
    (device as unknown as { deviceAcquired: boolean }).deviceAcquired = true;
    const release = jest.fn().mockResolvedValue(true);
    device.deviceConnector = { release, disconnect: jest.fn() } as never;
    const commands = new DeviceCommands(device, 'device-a');
    device.commands = commands;

    const pendingCall = commands.call('GetFeatures', {}).catch(error => error);
    await Promise.resolve();
    expect(commands.callPromise).toBeDefined();

    await device.release();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('device-a');
    expect(release).toHaveBeenCalledWith('device-a', false, false);
    await expect(pendingCall).resolves.toBeInstanceOf(Error);
    expect(commands.callPromise).toBeUndefined();
  });

  it('clears callPromise once a call settles', async () => {
    const call = jest.fn().mockResolvedValue({ type: 'Success', message: {} });
    jest.spyOn(TransportManager, 'getTransport').mockReturnValue({
      call,
    } as unknown as DeviceCommands['transport']);
    const device = Device.fromDescriptor({
      id: 'device-a',
      path: 'device-a',
      name: 'OneKey Pro 2',
      debug: false,
      commType: 'ble',
      protocolType: 'V2',
    });
    const commands = new DeviceCommands(device, 'device-a');

    await commands.call('GetFeatures', {});

    expect(call).toHaveBeenCalledTimes(1);
    expect(commands.callPromise).toBeUndefined();
  });
});

describe('DeviceCommands Protocol V2 DeviceTimeSync / DeviceTimeGet failures', () => {
  it('maps BLE coprocessor time unavailable failures to DeviceBusy', async () => {
    const commands = createCommands();
    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 0,
            message: 'Time request unavailable',
          },
        } as any,
        'DeviceTimeSync'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
    });

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: 0,
            message: 'Time sync unavailable',
          },
        } as any,
        'DeviceTimeGet'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceBusy,
    });
  });

  it('maps DeviceError_NotInitialized to NotInitialized and Invalid time to CallMethodInvalidParameter', async () => {
    const commands = createCommands();
    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_ProcessError',
            subcode: DeviceErrorCode.DeviceError_NotInitialized,
            message: 'Wallet not initialized',
          },
        } as any,
        'DeviceTimeSync'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.NotInitialized,
    });

    await expect(
      commands._filterCommonTypes(
        {
          type: 'Failure',
          message: {
            code: 'Failure_DataError',
            subcode: 0,
            message: 'Invalid time',
          },
        } as any,
        'DeviceTimeSync'
      )
    ).rejects.toMatchObject({
      errorCode: HardwareErrorCode.CallMethodInvalidParameter,
    });
  });
});

describe('DeviceCommands Protocol V2 TOTP failures (aligned with firmware-pro2 totp_host_flow.c)', () => {
  it.each([
    ['Device locked', DeviceErrorCode.DeviceError_DeviceLocked, HardwareErrorCode.DeviceLocked],
    ['Device busy', 9, HardwareErrorCode.DeviceBusy],
    [
      'PIN cancelled',
      DeviceSessionErrorCode.DeviceSessionError_UserCancelled,
      HardwareErrorCode.DeviceBusy,
    ],
    [
      'Requested command not allowed while a firmware update is in progress',
      undefined,
      HardwareErrorCode.DeviceBusy,
    ],
  ])(
    'distinguishes shared failures from TOTP subcodes for "%s"',
    async (message, subcode, errorCode) => {
      await expect(
        createCommands()._filterCommonTypes(
          {
            type: 'Failure',
            message: { code: 'Failure_ProcessError', message, subcode },
          } as any,
          'TotpExport'
        )
      ).rejects.toMatchObject({ errorCode, params: { subcode } });
    }
  );

  it.each([
    ['TotpImport', 'Failure_DataError', 'Not enough TOTP slots', HardwareErrorCode.RuntimeError, 2],
    [
      'TotpImport',
      'Failure_DataError',
      'Invalid TOTP request',
      HardwareErrorCode.CallMethodInvalidParameter,
      8,
    ],
    [
      'TotpImport',
      'Failure_ProcessError',
      'TOTP import not supported',
      HardwareErrorCode.DeviceNotSupportMethod,
      undefined,
    ],
    ['TotpExport', 'Failure_ProcessError', 'Cancelled', HardwareErrorCode.ActionCancelled, 3],
    ['TotpImport', 'Failure_ProcessError', 'Device busy', HardwareErrorCode.DeviceBusy, 9],
    ['TotpExport', 'Failure_ProcessError', 'Device locked', HardwareErrorCode.DeviceLocked, 10],
    [
      'TotpImport',
      'Failure_ProcessError',
      'SE request timed out',
      HardwareErrorCode.PollingTimeout,
      11,
    ],
  ])(
    'maps %s %s "%s" to expected HardwareErrorCode',
    async (callType, code, message, expectedCode, expectedSubcode) => {
      const commands = createCommands();
      await expect(
        commands._filterCommonTypes(
          {
            type: 'Failure',
            message: {
              code,
              message,
            },
          } as any,
          callType as any
        )
      ).rejects.toMatchObject({
        errorCode: expectedCode,
        ...(expectedSubcode !== undefined ? { params: { subcode: expectedSubcode } } : {}),
      });
    }
  );
});
