import { EDeviceType, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType, ProtocolV2LinkError } from '@onekeyfe/hd-transport';
import { encode as encodeJpeg } from 'jpeg-js';

import DeviceApplyThemeBundle from '../src/api/protocol-v2/DeviceApplyThemeBundle';
import DeviceGetTheme from '../src/api/protocol-v2/DeviceGetTheme';
import DeviceResetTheme from '../src/api/protocol-v2/DeviceResetTheme';
import DeviceUploadTheme from '../src/api/protocol-v2/DeviceUploadTheme';
import { runWithProtocolV2Deadline } from '../src/api/helpers/protocolV2TimeoutBudget';
import { runMethodWithUnlockPolicy } from '../src/protocols/protocol-v2/unlockPolicyRunner';
import DataManager from '../src/data-manager/DataManager';
import { Device } from '../src/device/Device';
import { mapDeviceSettingsToState } from '../src/device/DeviceStateMapper';
import { projectFeatures } from '../src/device/DeviceStateProjector';
import { DeviceStateStore, createEmptyDeviceState } from '../src/device/DeviceStateStore';
import { UI_REQUEST } from '../src/events/ui-request';
import { LoggerNames, getLogger } from '../src/utils';
import { buildPro2HostAssetPackage, encodeUtf8 } from '../src/utils/pro2HostAssetPackage';
import {
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_SIZE,
  PRO2_THEME_MANIFEST_MAX_SIZE,
} from '../src/utils/pro2Theme';

const metadata = { guid: '12345678-1234-4234-8234-123456789abc', name: 'Softies', version: '1.0' };
const packagePath = `vol1:/theme/theme_${metadata.guid}.okpkg`;
const previousGuid = 'aabbccdd-1234-4234-8234-123456789abc';

jest.mock('../src/data/config', () => ({
  DEFAULT_DOMAIN: 'https://example.com/',
  getSDKVersion: () => '0.0.0-test',
}));

const createJpegBase64 = (width: number, height: number, fill = 0x44) => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill;
    data[i + 1] = (fill + 0x20) % 256;
    data[i + 2] = (fill + 0x40) % 256;
    data[i + 3] = 0xff;
  }
  return encodeJpeg({ width, height, data }, 85).data.toString('base64');
};

function createThemeDeviceMock(options?: {
  supportedMessages?: number[];
  firmware?: string;
  initialThemeGuid?: string | null;
  refreshedThemeGuid?: string | null;
  transportType?: string;
  failRefresh?: boolean;
}) {
  const supportedMessages = options?.supportedMessages ?? [60411, 60412, 60805];
  let activeGuid = options?.initialThemeGuid === undefined ? '' : options.initialThemeGuid;
  const writes: Array<{
    path: string;
    offset: number;
    total_size: number;
    data: Uint8Array;
    overwrite?: boolean;
  }> = [];
  const calls: Array<{ name: string; params: any }> = [];
  const uploadedChunks: Uint8Array[] = [];

  const typedCall = jest.fn(
    async (
      name: string,
      _responseType: string,
      params: {
        file?: { path: string; offset: number; total_size: number; data: Uint8Array };
        overwrite?: boolean;
        settings?: Record<string, unknown>;
      },
      callOpts?: {
        fileWritePipeline?: {
          onResponse: (resp: unknown) => void;
          next: () => Promise<
            | {
                file: { path: string; offset: number; total_size: number; data: Uint8Array };
                overwrite?: boolean;
              }
            | undefined
          >;
        };
      }
    ) => {
      calls.push({ name, params });

      if (name === 'FilesystemFileRead') return { message: { data: new Uint8Array(64).fill(1) } };
      if (name === 'PortfolioUpdate') return { message: {} };
      if (name === 'DeviceSettingsGet') {
        return { message: { theme_guid: activeGuid ?? undefined } };
      }
      if (name === 'FilesystemFileWrite') {
        if (!params.file) {
          throw new Error('Missing file payload');
        }
        if (callOpts?.fileWritePipeline) {
          let req = { type: name, file: params.file, overwrite: params.overwrite };
          // eslint-disable-next-line no-constant-condition
          while (true) {
            writes.push({
              path: req.file.path,
              offset: req.file.offset,
              total_size: req.file.total_size,
              data: req.file.data,
              overwrite: req.overwrite,
            });
            uploadedChunks.push(req.file.data);
            const processed = req.file.offset + req.file.data.byteLength;
            const resp = {
              type: 'FilesystemFile',
              message: {
                path: req.file.path,
                offset: req.file.offset,
                total_size: req.file.total_size,
                processed_byte: processed,
              },
            };
            callOpts.fileWritePipeline.onResponse(resp);
            const next = await callOpts.fileWritePipeline.next();
            if (!next) {
              return resp;
            }
            req = {
              type: name,
              file: next.file,
              overwrite: next.overwrite,
            };
          }
        }

        writes.push({
          path: params.file.path,
          offset: params.file.offset,
          total_size: params.file.total_size,
          data: params.file.data,
          overwrite: params.overwrite,
        });
        uploadedChunks.push(params.file.data);
        return {
          message: {
            path: params.file.path,
            offset: params.file.offset,
            total_size: params.file.total_size,
            processed_byte: params.file.offset + params.file.data.byteLength,
          },
        };
      }

      if (name === 'DeviceSettingsSet') {
        activeGuid = params.settings?.theme_guid as string;
        return { message: { message: 'ok' } };
      }

      throw new Error(`Unexpected typedCall: ${name}`);
    }
  );

  const device = {
    state: {
      identity: { deviceType: 'pro2' },
      status: { mode: 'normal', initialized: true, unlocked: true },
      versions: { firmware: options?.firmware ?? '1.0.3', bootloader: '9.0.0' },
      settings: {
        themeGuid: options?.initialThemeGuid !== undefined ? options.initialThemeGuid : null,
      },
      raw: { protocolV2ProtocolInfo: { supported_messages: supportedMessages } },
    },
    commands: {
      typedCall,
    },
    isProtocolV2: () => true,
    isBootloader: () => false,
    isRomloader: () => false,
    getCurrentFirmwareType: () => 'all',
    toMessageObject: () => ({ connectId: 'connect-id', features: {} }),
    ensureProtocolV2RuntimeContext: jest.fn(() =>
      Promise.resolve({
        supported_messages: supportedMessages,
      })
    ),
    refreshProtocolV2SettingsAfterMutation: jest.fn(() => {
      if (options?.failRefresh) {
        return Promise.reject(new Error('transient settings readback failure'));
      }
      device.state.settings.themeGuid =
        options?.refreshedThemeGuid !== undefined ? options.refreshedThemeGuid : metadata.guid;
      return Promise.resolve();
    }),
  };

  return { device, typedCall, writes, calls, uploadedChunks };
}

describe('DeviceUploadTheme and DeviceResetTheme', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('validates theme parameters strictly during init before transport IO', () => {
    const icon254 = createJpegBase64(254, 255);
    const badInputs: Array<{ payload: Record<string, unknown>; match: RegExp }> = [
      { payload: {}, match: /at least one hero icon or portfolio gradient setting/i },
      { payload: { guid: 'vol1:/theme/theme.json' }, match: /lowercase UUID/i },
      { payload: { name: '', portfolioGradient: true }, match: /non-empty/i },
      { payload: { version: '', portfolioGradient: true }, match: /non-empty/i },
      {
        payload: { portfolioGradient: 'yes' },
        match: /must be a boolean/i,
      },
      {
        payload: { heroIcons: [] },
        match: /must be an object/i,
      },
      {
        payload: { heroIcons: { invalidSlot: icon254 } },
        match: /not a supported theme hero icon/i,
      },
      {
        payload: { heroIcons: { scan: icon254 } },
        match: /255x255 JPEG image/i,
      },
      {
        payload: { portfolioGradient: true, chunkSize: 0 },
        match: /positive integer/i,
      },
      {
        payload: { portfolioGradient: true, timeoutMs: -5 },
        match: /positive integer/i,
      },
    ];

    for (const { payload, match } of badInputs) {
      const method = new DeviceUploadTheme({
        id: 1,
        payload: { method: 'deviceUploadTheme', ...metadata, ...payload } as any,
      });
      expect(() => method.init()).toThrow(match);
    }

    const resetBadTimeout = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme', timeoutMs: 0 },
    });
    expect(() => resetBadTimeout.init()).toThrow(/positive integer/i);
  });

  test('uploads theme package to a GUID-specific path, prompts confirmation, and refreshes themeGuid', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native');
    const scanJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE, 0x22);
    const nftJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE, 0x88);
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        ...metadata,
        portfolioGradient: true,
        heroIcons: {
          nftGallery: nftJpeg,
          scan: scanJpeg,
        },
      },
    });
    const postMessage = jest.fn();
    method.postMessage = postMessage;
    method.init();

    expect(method.getSupportedProtocols()).toEqual(['V2']);
    expect(method.unlockPolicy).toBe('unlock-before-run');
    expect(method.protocolV2PreUnlockPinType).toBe(DeviceSessionPinType.Any);
    expect(method.skipForceUpdateCheck).toBe(true);
    expect(method.useDevicePassphraseState).toBe(false);

    const { device, writes, calls } = createThemeDeviceMock({
      transportType: 'ble',
      refreshedThemeGuid: metadata.guid,
    });
    method.device = device as any;

    const res = await method.run();

    expect(writes.length).toBeGreaterThan(1);
    expect(writes[0].path).toBe(packagePath);
    expect(writes[0].overwrite).toBe(true);
    for (const write of writes) {
      expect(write.data.byteLength).toBeLessThanOrEqual(1800);
    }

    const lastCall = calls[calls.length - 1];
    expect(lastCall).toEqual({
      name: 'DeviceSettingsSet',
      params: { settings: { theme_guid: metadata.guid } },
    });

    const uiMessages = postMessage.mock.calls.map(([msg]) => msg);
    expect(uiMessages.some(msg => msg.type === UI_REQUEST.DEVICE_PROGRESS)).toBe(true);
    const buttonMsg = uiMessages.find(msg => msg.type === UI_REQUEST.REQUEST_BUTTON);
    expect(buttonMsg).toBeDefined();
    expect(buttonMsg.payload).toMatchObject({
      source: 'method-lifecycle',
      reason: 'device-management',
      completion: 'operation-completed',
      deviceOnly: true,
      operation: 'deviceUploadTheme',
    });

    expect(device.refreshProtocolV2SettingsAfterMutation).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      path: packagePath,
      themeGuid: metadata.guid,
      size: writes[0].total_size,
      entries: [
        'theme.json',
        PRO2_THEME_HERO_ICON_FILES.scan,
        PRO2_THEME_HERO_ICON_FILES.nftGallery,
      ],
      manifest: {
        ...metadata,
        files: [PRO2_THEME_HERO_ICON_FILES.scan, PRO2_THEME_HERO_ICON_FILES.nftGallery],
        options: { portfolio_gradient: true },
      },
      message: 'ok',
    });
  });

  test('rejects an active GUID before writing the package', async () => {
    const method = new DeviceUploadTheme({
      id: 1,
      payload: { method: 'deviceUploadTheme', ...metadata, portfolioGradient: false },
    });
    method.init();
    const { device, calls } = createThemeDeviceMock({ initialThemeGuid: metadata.guid });
    method.device = device as any;
    await expect(method.run()).rejects.toThrow('Cannot overwrite the active theme');
    expect(calls.map(call => call.name)).toEqual(['DeviceSettingsGet']);
  });

  test('blocks writes when fresh settings omit the active GUID despite a cached default', async () => {
    const method = new DeviceUploadTheme({
      id: 1,
      payload: { method: 'deviceUploadTheme', ...metadata, portfolioGradient: false },
    });
    method.init();
    const { device, writes } = createThemeDeviceMock({ initialThemeGuid: null });
    device.state.settings.themeGuid = '';
    method.device = device as any;
    await expect(method.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceNotSupportMethod,
    });
    expect(writes).toHaveLength(0);
  });

  test('includes a manifest for icon-only themes', async () => {
    const iconJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE);
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        ...metadata,
        heroIcons: { tips: iconJpeg },
      },
    });
    method.postMessage = jest.fn();
    method.init();

    const { device } = createThemeDeviceMock({
      refreshedThemeGuid: metadata.guid,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res.entries).toEqual(['theme.json', PRO2_THEME_HERO_ICON_FILES.tips]);
    expect(res.manifest).toEqual({ ...metadata, files: ['hero_icons/hero_icon_tips.bin'] });
    expect(res.themeGuid).toBe(metadata.guid);
  });

  test('does not replay or reject upload when post-apply settings refresh fails, and returns null themeGuid', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        ...metadata,
        portfolioGradient: false,
      },
    });
    method.postMessage = jest.fn();
    method.init();

    const { device, writes } = createThemeDeviceMock({
      initialThemeGuid: previousGuid,
      failRefresh: true,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res.themeGuid).toBeNull();
    expect(res.path).toBe(packagePath);
    const previousWrites = writes.length;
    device.state.settings.themeGuid = null;
    await expect(method.run()).rejects.toThrow('Cannot overwrite the active theme');
    expect(writes).toHaveLength(previousWrites);
    expect(warn).toHaveBeenCalled();
  });

  test('rejects theme upload/reset before transport writes when firmware lacks required messages', async () => {
    const upload = new DeviceUploadTheme({
      id: 1,
      payload: { method: 'deviceUploadTheme', ...metadata, portfolioGradient: true },
    });
    upload.init();
    const { device: noSetDevice, typedCall } = createThemeDeviceMock({
      supportedMessages: [60805],
    });
    upload.device = noSetDevice as any;
    await expect(upload.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceNotSupportMethod,
    });
    expect(typedCall).not.toHaveBeenCalled();

    const reset = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme' },
    });
    reset.init();
    reset.device = noSetDevice as any;
    await expect(reset.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceNotSupportMethod,
    });
  });

  test('does not send DeviceSettingsSet or prompt when file upload fails', async () => {
    const method = new DeviceUploadTheme({
      id: 1,
      payload: { method: 'deviceUploadTheme', ...metadata, portfolioGradient: true },
    });
    const postMessage = jest.fn();
    method.postMessage = postMessage;
    method.init();

    const { device, typedCall } = createThemeDeviceMock();
    typedCall
      .mockResolvedValueOnce({ message: { theme_guid: '' } })
      .mockRejectedValueOnce(new Error('write failure'));
    method.device = device as any;

    await expect(method.run()).rejects.toThrow('write failure');
    expect(typedCall.mock.calls.some(([name]: [string]) => name === 'DeviceSettingsSet')).toBe(
      false
    );
    expect(postMessage.mock.calls.some(([msg]) => msg.type === UI_REQUEST.REQUEST_BUTTON)).toBe(
      false
    );
  });

  test('DeviceResetTheme clears theme_guid with empty string and refreshes device state', async () => {
    const method = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme', timeoutMs: 30_000 },
    });
    method.init();

    expect(method.getSupportedProtocols()).toEqual(['V2']);
    expect(method.unlockPolicy).toBe('unlock-before-run');
    expect(method.protocolV2PreUnlockPinType).toBe(DeviceSessionPinType.Any);
    expect(method.protocolV2UiInteraction).toEqual({
      request: 'button',
      source: 'method-lifecycle',
      reason: 'device-management',
      completion: 'operation-completed',
      deviceOnly: true,
      operation: 'deviceResetTheme',
    });

    const { device, calls } = createThemeDeviceMock({
      initialThemeGuid: metadata.guid,
      refreshedThemeGuid: '',
    });
    method.device = device as any;

    const res = await method.run();
    expect(calls).toEqual([
      { name: 'DeviceSettingsSet', params: { settings: { theme_guid: '' } } },
    ]);
    expect(device.refreshProtocolV2SettingsAfterMutation).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      themeGuid: '',
      message: 'ok',
    });
  });

  test('DeviceResetTheme warns and returns null themeGuid if readback fails after confirmed reset', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
    const method = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme' },
    });
    method.init();

    const { device } = createThemeDeviceMock({
      initialThemeGuid: metadata.guid,
      failRefresh: true,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res).toEqual({
      themeGuid: null,
      message: 'ok',
    });
    expect(warn).toHaveBeenCalled();
  });

  test('invalidates cached themeGuid via settings-write before readback in reset and upload even if DeviceSettingsGet fails or omits theme_guid', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});

    const runWithStore = async (action: 'reset' | 'upload', omitThemeGuidOnReadback = false) => {
      const store = new DeviceStateStore({
        ...createEmptyDeviceState({ deviceType: 'pro2' as any, serialNo: 'PRO2-001' }),
        protocol: 'V2',
        status: {
          mode: 'normal',
          initialized: true,
          unlocked: true,
          firmwarePresent: true,
          backupRequired: null,
          noBackup: null,
          unfinishedBackup: null,
          recoveryMode: null,
          passphraseProtection: null,
          pinProtection: null,
          attachToPinEnabled: null,
          unlockedAttachPin: null,
        },
        settings: {
          ...createEmptyDeviceState().settings,
          themeGuid: previousGuid,
        },
      });
      const updateSpy = jest.fn((patch: any, source: any) => {
        store.update(patch, source);
      });
      const typedCall = jest.fn(
        (
          name: string,
          _res?: string,
          params?: { file?: { path: string; offset: number; total_size: number; data: Uint8Array } }
        ) => {
          if (name === 'DeviceSettingsGet') {
            return Promise.resolve({ message: { theme_guid: previousGuid } });
          }
          if (name === 'FilesystemFileWrite' && params?.file) {
            return Promise.resolve({
              message: {
                path: params.file.path,
                offset: params.file.offset,
                total_size: params.file.total_size,
                processed_byte: params.file.offset + params.file.data.byteLength,
              },
            });
          }
          if (name === 'DeviceSettingsSet') {
            return Promise.resolve({ message: { message: 'ok' } });
          }
          return Promise.reject(new Error(`Unexpected typedCall: ${name}`));
        }
      );

      const deviceMock: any = {
        get state() {
          return store.getState();
        },
        commands: {
          typedCall,
          isProtocolV2BleTransport: () => false,
        },
        isProtocolV2: () => true,
        isBootloader: () => false,
        isRomloader: () => false,
        getCurrentFirmwareType: () => 'all',
        toMessageObject: () => ({ connectId: 'connect-id', features: {} }),
        updateState: updateSpy,
        ensureProtocolV2RuntimeContext: jest.fn(() =>
          Promise.resolve({
            supported_messages: [60411, 60412, 60805],
          })
        ),
        refreshProtocolV2SettingsAfterMutation: jest.fn(() => {
          expect(store.getState()?.settings.themeGuid).toBeNull();
          if (!omitThemeGuidOnReadback) {
            return Promise.reject(new Error('DeviceSettingsGet timeout'));
          }
          store.update(mapDeviceSettingsToState({ brightness: 80 } as any), 'settings-read');
          return Promise.resolve();
        }),
      };

      const method =
        action === 'reset'
          ? new DeviceResetTheme({ id: 1, payload: { method: 'deviceResetTheme' } })
          : new DeviceUploadTheme({
              id: 2,
              payload: { method: 'deviceUploadTheme', ...metadata, portfolioGradient: false },
            });
      method.postMessage = jest.fn();
      method.init();
      method.device = deviceMock;

      const res = await method.run();
      return { res, store, updateSpy };
    };

    const resetTimeout = await runWithStore('reset', false);
    expect(resetTimeout.res).toEqual({ themeGuid: null, message: 'ok' });
    expect(resetTimeout.updateSpy).toHaveBeenCalledWith(
      { settings: { themeGuid: null } },
      'settings-write'
    );
    const resetState = resetTimeout.store.getState();
    expect(resetState?.settings.themeGuid).toBeNull();
    expect(resetState).toBeDefined();
    if (resetState) {
      expect(projectFeatures(resetState).themeGuid).toBeNull();
    }
    expect(warn).toHaveBeenCalled();

    const uploadTimeout = await runWithStore('upload', false);
    expect((uploadTimeout.res as any).themeGuid).toBeNull();
    expect(uploadTimeout.updateSpy).toHaveBeenCalledWith(
      { settings: { themeGuid: null } },
      'settings-write'
    );
    const uploadState = uploadTimeout.store.getState();
    expect(uploadState?.settings.themeGuid).toBeNull();
    expect(uploadState).toBeDefined();
    if (uploadState) {
      expect(projectFeatures(uploadState).themeGuid).toBeNull();
    }

    const omittedThemeGuid = await runWithStore('reset', true);
    expect(omittedThemeGuid.res).toEqual({ themeGuid: null, message: 'ok' });
    const omittedState = omittedThemeGuid.store.getState();
    expect(omittedState?.settings.themeGuid).toBeNull();
    expect(omittedState).toBeDefined();
    if (omittedState) {
      expect(projectFeatures(omittedState).themeGuid).toBeNull();
    }
  });

  test('enforces a single shared timeoutMs budget across upload chunks, confirmation, and readback', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const observedTimeouts: Array<{ name: string; timeoutMs?: number }> = [];
      const { device, typedCall } = createThemeDeviceMock();

      typedCall.mockImplementation(
        (
          name: string,
          _resType: string,
          params: { file?: { path: string; offset: number; total_size: number; data: Uint8Array } },
          callOpts?: { timeoutMs?: number }
        ) => {
          observedTimeouts.push({ name, timeoutMs: callOpts?.timeoutMs });
          now += 15;
          if (name === 'DeviceSettingsGet') {
            return Promise.resolve({ message: { theme_guid: '' } });
          }
          if (name === 'FilesystemFileWrite' && params.file) {
            return Promise.resolve({
              message: {
                path: params.file.path,
                offset: params.file.offset,
                total_size: params.file.total_size,
                processed_byte: params.file.offset + params.file.data.byteLength,
              },
            });
          }
          if (name === 'DeviceSettingsSet') {
            return Promise.resolve({ message: { message: 'ok' } });
          }
          return Promise.reject(new Error(`Unexpected typedCall: ${name}`));
        }
      );

      device.refreshProtocolV2SettingsAfterMutation = jest.fn(
        () =>
          new Promise<void>(() => {
            // Hang indefinitely to verify bounded readback respects remaining timeoutMs budget.
          })
      );

      const method = new DeviceUploadTheme({
        id: 1,
        payload: {
          method: 'deviceUploadTheme',
          ...metadata,
          portfolioGradient: true,
          chunkSize: 4096,
          timeoutMs: 200,
        },
      });
      method.postMessage = jest.fn();
      method.init();
      method.device = device as any;

      const res = await method.run();

      const writeCall = observedTimeouts.find(entry => entry.name === 'FilesystemFileWrite');
      const setCall = observedTimeouts.find(entry => entry.name === 'DeviceSettingsSet');
      expect(observedTimeouts[0]).toEqual({ name: 'DeviceSettingsGet', timeoutMs: 200 });
      expect(writeCall?.timeoutMs).toBeLessThan(200);
      expect(setCall?.timeoutMs).toBeLessThan(Number(writeCall?.timeoutMs));
      expect(res.themeGuid).toBeNull();
      expect(warn).toHaveBeenCalled();

      // When total write time already exceeds timeoutMs, confirmation never starts.
      observedTimeouts.length = 0;
      const expiredMethod = new DeviceUploadTheme({
        id: 2,
        payload: {
          method: 'deviceUploadTheme',
          ...metadata,
          portfolioGradient: true,
          chunkSize: 4096,
          timeoutMs: 60,
        },
      });
      expiredMethod.postMessage = jest.fn();
      expiredMethod.init();
      expiredMethod.device = device as any;

      await expect(expiredMethod.run()).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleTimeoutError,
      });
      expect(observedTimeouts.some(entry => entry.name === 'DeviceSettingsSet')).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('DeviceGetTheme', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createGetThemeDeviceMock(options?: {
    supportedMessages?: number[];
    mode?: 'normal' | 'bootloader' | 'romloader';
    unlocked?: boolean;
    themeGuid?: string | null;
    manifestBytes?: Uint8Array | null;
    ble?: boolean;
    unlockResultUnlocked?: boolean;
  }) {
    const supportedMessages = options?.supportedMessages ?? [60411, 60802, 60804];
    const mode = options?.mode ?? 'normal';
    let unlocked = options?.unlocked ?? true;
    const themeGuid = options?.themeGuid !== undefined ? options.themeGuid : metadata.guid;
    const manifestBytes =
      options?.manifestBytes === null
        ? null
        : buildPro2HostAssetPackage([
            {
              name: 'theme.json',
              data:
                options?.manifestBytes ??
                encodeUtf8(
                  JSON.stringify({
                    ...metadata,
                    files: [],
                    options: { portfolio_gradient: true },
                  })
                ),
            },
          ]);

    const typedCall = jest.fn(
      (
        name: string,
        _responseType: string,
        params: { file?: { offset?: number }; chunk_len?: number }
      ) => {
        if (name === 'FilesystemPathInfoQuery') {
          if (!manifestBytes) {
            return Promise.resolve({ message: { exist: false, directory: false, size: 0 } });
          }
          return Promise.resolve({
            message: { exist: true, directory: false, size: manifestBytes.byteLength },
          });
        }
        if (name === 'FilesystemFileRead') {
          if (!manifestBytes) {
            return Promise.reject(new Error('Unexpected FilesystemFileRead when manifest missing'));
          }
          const offset = params.file?.offset ?? 0;
          const chunkLen = params.chunk_len ?? manifestBytes.byteLength;
          return Promise.resolve({
            message: {
              data: manifestBytes.slice(offset, offset + chunkLen),
            },
          });
        }
        return Promise.reject(new Error(`Unexpected typedCall: ${name}`));
      }
    );

    const getDeviceState = jest.fn(() =>
      Promise.resolve({
        status: { mode, unlocked },
        settings: { themeGuid },
      })
    );

    const unlockDevice = jest.fn(() => {
      unlocked = options?.unlockResultUnlocked ?? true;
      return Promise.resolve({ unlocked });
    });

    const device = {
      commands: {
        typedCall,
      },
      isProtocolV2: () => true,
      getCurrentFirmwareType: () => 'all',
      toMessageObject: () => ({ connectId: 'connect-id', features: {} }),
      ensureProtocolV2RuntimeContext: jest.fn(() =>
        Promise.resolve({
          supported_messages: supportedMessages,
        })
      ),
      getDeviceState,
      unlockDevice,
    };

    return { device, typedCall, getDeviceState, unlockDevice };
  }

  test('validates unlockOnLocked and timeoutMs parameters cleanly', () => {
    const badUnlock = new DeviceGetTheme({
      id: 1,
      payload: { method: 'deviceGetTheme', unlockOnLocked: 'yes' } as any,
    });
    expect(() => badUnlock.init()).toThrow(/must be a boolean/i);

    const badTimeout = new DeviceGetTheme({
      id: 2,
      payload: { method: 'deviceGetTheme', timeoutMs: 0 },
    });
    expect(() => badTimeout.init()).toThrow(/positive integer/i);
  });

  test('short-circuits default themes without unlocking or filesystem reads', async () => {
    const { device, typedCall, unlockDevice } = createGetThemeDeviceMock({
      unlocked: false,
      themeGuid: '',
    });
    const method = new DeviceGetTheme({ id: 1, payload: { method: 'deviceGetTheme' } });
    method.init();
    method.device = device as any;

    await expect(method.run()).resolves.toEqual({
      active: false,
      themeGuid: null,
      manifest: null,
      manifestPresent: false,
      unlocked: false,
    });
    expect(unlockDevice).not.toHaveBeenCalled();
    expect(typedCall).not.toHaveBeenCalled();
  });

  test('returns locked status cleanly when unlockOnLocked is false and unlocks when true', async () => {
    const passiveMock = createGetThemeDeviceMock({ unlocked: false });
    const passiveMethod = new DeviceGetTheme({ id: 1, payload: { method: 'deviceGetTheme' } });
    passiveMethod.init();
    passiveMethod.device = passiveMock.device as any;

    await expect(passiveMethod.run()).resolves.toEqual({
      active: true,
      themeGuid: metadata.guid,
      manifest: null,
      manifestPresent: false,
      unlocked: false,
    });
    expect(passiveMock.unlockDevice).not.toHaveBeenCalled();
    expect(passiveMock.typedCall).not.toHaveBeenCalled();

    const interactiveMock = createGetThemeDeviceMock({ unlocked: false });
    const postMessage = jest.fn();
    const interactiveMethod = new DeviceGetTheme({
      id: 2,
      payload: { method: 'deviceGetTheme', unlockOnLocked: true, timeoutMs: 30_000 },
    });
    interactiveMethod.postMessage = postMessage;
    interactiveMethod.init();
    interactiveMethod.device = interactiveMock.device as any;

    const interactiveRes = await interactiveMethod.run();
    expect(interactiveMock.unlockDevice).toHaveBeenCalledWith(
      DeviceSessionPinType.Any,
      expect.objectContaining({ emitUiEvent: false })
    );
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: UI_REQUEST.REQUEST_PIN })
    );
    expect(interactiveRes).toEqual({
      active: true,
      themeGuid: metadata.guid,
      manifest: {
        ...metadata,
        files: [],
        options: { portfolio_gradient: true },
      },
      manifestPresent: true,
      unlocked: true,
    });
  });

  test('reads chunked theme.json over BLE and handles missing or invalid manifests gracefully', async () => {
    const largeManifest = encodeUtf8(
      JSON.stringify({
        ...metadata,
        files: [],
        note: Array.from({ length: 500 }, (_, index) => index.toString(36)).join('-'),
      })
    );
    expect(largeManifest.byteLength).toBeGreaterThan(900);
    expect(largeManifest.byteLength).toBeLessThanOrEqual(PRO2_THEME_MANIFEST_MAX_SIZE);

    const bleSpy = jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native');
    const bleMock = createGetThemeDeviceMock({
      unlocked: true,
      manifestBytes: largeManifest,
    });
    const bleMethod = new DeviceGetTheme({ id: 1, payload: { method: 'deviceGetTheme' } });
    bleMethod.init();
    bleMethod.device = bleMock.device as any;

    const bleRes = await bleMethod.run();
    bleSpy.mockRestore();
    expect(bleRes.manifest?.guid).toBe(metadata.guid);
    expect(bleRes.manifestPresent).toBe(true);
    expect(bleMock.typedCall).toHaveBeenCalledWith(
      'FilesystemPathInfoQuery',
      'FilesystemPathInfo',
      { path: packagePath },
      undefined
    );
    const reads = bleMock.typedCall.mock.calls.filter(([type]) => type === 'FilesystemFileRead');
    expect(reads.length).toBeGreaterThan(3);
    for (const [, , request] of reads) {
      expect(request.file).toMatchObject({ path: packagePath });
      expect(request.chunk_len).toBeLessThanOrEqual(900);
    }

    const mismatchedMock = createGetThemeDeviceMock({ themeGuid: previousGuid });
    const mismatchedMethod = new DeviceGetTheme({ id: 4, payload: { method: 'deviceGetTheme' } });
    mismatchedMethod.init();
    mismatchedMethod.device = mismatchedMock.device as any;
    await expect(mismatchedMethod.run()).resolves.toMatchObject({
      themeGuid: previousGuid,
      manifest: null,
      manifestPresent: true,
    });

    const missingMock = createGetThemeDeviceMock({ unlocked: true, manifestBytes: null });
    const missingMethod = new DeviceGetTheme({ id: 2, payload: { method: 'deviceGetTheme' } });
    missingMethod.init();
    missingMethod.device = missingMock.device as any;
    await expect(missingMethod.run()).resolves.toEqual({
      active: true,
      themeGuid: metadata.guid,
      manifest: null,
      manifestPresent: false,
      unlocked: true,
    });

    const corruptMock = createGetThemeDeviceMock({
      unlocked: true,
      manifestBytes: encodeUtf8('{corrupt'),
    });
    const corruptMethod = new DeviceGetTheme({ id: 3, payload: { method: 'deviceGetTheme' } });
    corruptMethod.init();
    corruptMethod.device = corruptMock.device as any;
    await expect(corruptMethod.run()).resolves.toEqual({
      active: true,
      themeGuid: metadata.guid,
      manifest: null,
      manifestPresent: true,
      unlocked: true,
    });
  });

  test('rejects bootloader mode and unsupported firmware cleanly', async () => {
    const bootloaderMock = createGetThemeDeviceMock({ mode: 'bootloader' });
    const bootloaderMethod = new DeviceGetTheme({
      id: 1,
      payload: { method: 'deviceGetTheme' },
    });
    bootloaderMethod.init();
    bootloaderMethod.device = bootloaderMock.device as any;
    await expect(bootloaderMethod.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.NotAllowInBootloaderMode,
    });

    const unsupportedMock = createGetThemeDeviceMock({ supportedMessages: [60802, 60804] });
    const unsupportedMethod = new DeviceGetTheme({
      id: 2,
      payload: { method: 'deviceGetTheme' },
    });
    unsupportedMethod.init();
    unsupportedMethod.device = unsupportedMock.device as any;
    await expect(unsupportedMethod.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.DeviceNotSupportMethod,
    });
  });

  test('does not emit unhandledRejection when deadline expires before rejecting readback', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const preRejected = new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error('late readback rejection')), 10);
      });
      await expect(runWithProtocolV2Deadline(preRejected, Date.now() - 1)).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleTimeoutError,
      });

      let now = 2_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
      const { device, typedCall } = createThemeDeviceMock();
      typedCall.mockImplementation((name: string) => {
        if (name === 'DeviceSettingsSet') {
          now += 60;
          return Promise.resolve({ message: { message: 'ok' } });
        }
        return Promise.reject(new Error(`Unexpected typedCall: ${name}`));
      });
      device.refreshProtocolV2SettingsAfterMutation = jest.fn(
        () =>
          new Promise<void>((_, reject) => {
            setTimeout(() => reject(new Error('async readback error')), 10);
          })
      );

      const reset = new DeviceResetTheme({
        id: 1,
        payload: { method: 'deviceResetTheme', timeoutMs: 50 },
      });
      reset.init();
      reset.device = device as any;
      const res = await reset.run();
      nowSpy.mockRestore();

      await new Promise(resolve => {
        setTimeout(resolve, 25);
      });
      expect(res).toEqual({ themeGuid: null, message: 'ok' });
      expect(warn).toHaveBeenCalled();
      expect(device.refreshProtocolV2SettingsAfterMutation).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('shares deadlineAt across pre-unlock and stops pipelined BLE writes when budget expires', async () => {
    const getSettingsSpy = jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native');
    let now = 3_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const scanJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE, 0x33);
      const { device, typedCall } = createThemeDeviceMock({ transportType: 'ble' });
      (device as any).getCurrentDeviceType = () => EDeviceType.Pro2;
      (device.commands as any).device = device;
      let pipelineCallCount = 0;
      typedCall.mockImplementation(
        async (
          name: string,
          _resType: string,
          params: { file?: { path: string; offset: number; total_size: number; data: Uint8Array } },
          opts?: {
            deadlineAt?: number;
            fileWritePipeline?: {
              next: () => Promise<unknown>;
              onResponse: (resp: unknown) => void;
            };
          }
        ) => {
          if (name === 'DeviceStatusGet') {
            return { message: { unlocked: false } };
          }
          if (name === 'DeviceSettingsGet') {
            return { message: { theme_guid: '' } };
          }
          if (name === 'FilesystemFileWrite' && opts?.fileWritePipeline && params.file) {
            pipelineCallCount += 1;
            expect(opts.deadlineAt).toBe(3_000_120);
            now += 80;
            const nextChunk = await opts.fileWritePipeline.next();
            expect(nextChunk).toBeDefined();
            now += 50;
            await expect(opts.fileWritePipeline.next()).resolves.toBeUndefined();
            const offset = params.file.offset + params.file.data.byteLength;
            opts.fileWritePipeline.onResponse({
              type: 'FilesystemFile',
              message: {
                path: params.file.path,
                offset: params.file.offset,
                total_size: params.file.total_size,
                processed_byte: offset,
              },
            });
            return {
              type: 'FilesystemFile',
              message: {
                path: params.file.path,
                offset: params.file.offset,
                total_size: params.file.total_size,
                processed_byte: offset,
              },
            };
          }
          if (name === 'DeviceSettingsSet') {
            return { message: { message: 'ok' } };
          }
          return Promise.reject(new Error(`Unexpected typedCall: ${name}`));
        }
      );

      const method = new DeviceUploadTheme({
        id: 1,
        payload: {
          method: 'deviceUploadTheme',
          ...metadata,
          heroIcons: { scan: scanJpeg },
          timeoutMs: 120,
          deadlineAt: now + 120,
        },
      });
      method.postMessage = jest.fn();
      method.init();
      (device as any).updateProtocolV2Status = jest.fn((status: { unlocked?: boolean }) => {
        if (typeof status?.unlocked === 'boolean') {
          (device.state.status as any).unlocked = status.unlocked;
        }
        return device.state.status;
      });
      (device as any).unlockDevice = jest.fn(() => {
        now += 10;
        (device.state.status as any).unlocked = true;
        return Promise.resolve({ unlocked: true });
      });
      method.device = device as any;

      await expect(runMethodWithUnlockPolicy(method, device as any)).rejects.toMatchObject({
        errorCode: HardwareErrorCode.BleTimeoutError,
      });
      expect(pipelineCallCount).toBe(1);
    } finally {
      nowSpy.mockRestore();
      getSettingsSpy.mockRestore();
    }
  });

  test('does not use a legacy path as a GUID or prompt to unlock for invalid settings', async () => {
    const { device, unlockDevice, typedCall } = createGetThemeDeviceMock({
      unlocked: false,
      themeGuid: 'vol1:/theme/theme.json',
    });
    const method = new DeviceGetTheme({
      id: 1,
      payload: { method: 'deviceGetTheme', unlockOnLocked: true },
    });
    method.init();
    method.device = device as any;
    await expect(method.run()).resolves.toMatchObject({ active: false, themeGuid: null });
    expect(unlockDevice).not.toHaveBeenCalled();
    expect(typedCall).not.toHaveBeenCalled();
  });

  test('skips PIN unlock when package readback is unsupported', async () => {
    const unsupportedReadMock = createGetThemeDeviceMock({
      unlocked: false,
      themeGuid: metadata.guid,
      supportedMessages: [60411],
    });
    const unsupportedReadMethod = new DeviceGetTheme({
      id: 3,
      payload: { method: 'deviceGetTheme', unlockOnLocked: true, timeoutMs: 30_000 },
    });
    unsupportedReadMethod.init();
    unsupportedReadMethod.device = unsupportedReadMock.device as any;

    await expect(unsupportedReadMethod.run()).resolves.toEqual({
      active: true,
      themeGuid: metadata.guid,
      manifest: null,
      manifestPresent: false,
      unlocked: false,
    });
    expect(unsupportedReadMock.unlockDevice).not.toHaveBeenCalled();
    expect(unsupportedReadMock.typedCall).not.toHaveBeenCalled();
  });

  test('shares theme deadline across AskPin and StatusGet and drops timed-out USB keepSession state', async () => {
    const getSettingsSpy = jest
      .spyOn(DataManager, 'getSettings')
      .mockReturnValue('electron' as any);
    let now = 4_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const budgetDevice = Device.fromDescriptor({ path: 'usb-budget', protocolType: 'V2' } as any);
      const askPinCallOpts: Array<{ timeoutMs?: number; deadlineAt?: number } | undefined> = [];
      const statusCallOpts: Array<{ timeoutMs?: number; deadlineAt?: number } | undefined> = [];
      (budgetDevice as any).commands = {
        disposed: false,
        typedCall: jest.fn((name: string, _res: string, _msg: unknown, opts?: any) => {
          if (name === 'DeviceSessionAskPin') {
            askPinCallOpts.push(opts);
            now += 120;
            return Promise.resolve({ message: {} });
          }
          if (name === 'DeviceStatusGet') {
            statusCallOpts.push(opts);
            return Promise.resolve({ message: { mode: 'normal', unlocked: true } });
          }
          return Promise.reject(new Error(`Unexpected call: ${name}`));
        }),
      };

      const deadlineAt = now + 200;
      await expect(
        budgetDevice.unlockDevice(DeviceSessionPinType.Any, {
          emitUiEvent: false,
          timeoutMs: 200,
          deadlineAt,
        })
      ).resolves.toMatchObject({ unlocked: true });
      expect(askPinCallOpts).toEqual([{ timeoutMs: 200, deadlineAt }]);
      expect(statusCallOpts).toEqual([{ timeoutMs: 80, deadlineAt }]);

      const expiredDeadline = now + 100;
      (budgetDevice as any).commands.typedCall = jest.fn((name: string) => {
        if (name === 'DeviceSessionAskPin') {
          now += 120;
          return Promise.resolve({ message: {} });
        }
        return Promise.reject(new Error(`Unexpected call after expiry: ${name}`));
      });
      await expect(
        budgetDevice.unlockDevice(DeviceSessionPinType.Any, {
          emitUiEvent: false,
          timeoutMs: 100,
          deadlineAt: expiredDeadline,
        })
      ).rejects.toMatchObject({ errorCode: HardwareErrorCode.BleTimeoutError });

      let sessionCounter = 0;
      const acquire = jest.fn(() => {
        sessionCounter += 1;
        return Promise.resolve(`usb-session-${sessionCounter}`);
      });
      const release = jest.fn().mockResolvedValue(true);
      const disconnect = jest.fn().mockResolvedValue(undefined);
      const usbDevice = Device.fromDescriptor({ path: 'usb-path', protocolType: 'V2' } as any);
      usbDevice.deviceConnector = { acquire, release, disconnect } as any;

      const timedOutMethod = new DeviceGetTheme({
        id: 1,
        payload: { method: 'deviceGetTheme', unlockOnLocked: true, timeoutMs: 150 },
      });
      timedOutMethod.init();
      timedOutMethod.device = usbDevice;

      const askPinTimeouts: Array<number | undefined> = [];
      let callCount = 0;
      await expect(
        usbDevice.run(
          async () => {
            (usbDevice as any).commands = {
              disposed: false,
              dispose: jest.fn(function (this: { disposed: boolean }) {
                this.disposed = true;
                return Promise.resolve();
              }),
              typedCall: jest.fn((name: string, _res: string, _msg: unknown, opts?: any) => {
                callCount += 1;
                if (name === 'DeviceInfoGet') {
                  return Promise.resolve({
                    message: {
                      hw: { Device_type: 'Pro2', Serial_no: 'PRO2-001' },
                      main_mcu: { application: { Version: '1.0.1' } },
                    },
                  });
                }
                if (name === 'ProtocolInfoRequest') {
                  return Promise.resolve({
                    message: {
                      build_fingerprint: 'application__1.0.1__deadbeef__PROD__RELEASE',
                      supported_messages: [60411, 60602, 60802, 60804],
                    },
                  });
                }
                if (name === 'DeviceStatusGet') {
                  return Promise.resolve({ message: { unlocked: false } });
                }
                if (name === 'DeviceSettingsGet') {
                  return Promise.resolve({ message: { theme_guid: metadata.guid } });
                }
                if (name === 'DeviceSessionAskPin') {
                  askPinTimeouts.push(opts?.timeoutMs);
                  return Promise.reject(
                    new ProtocolV2LinkError(
                      'response-timeout',
                      'Protocol V2 response timeout after 150ms for DeviceSessionAskPin'
                    )
                  );
                }
                return Promise.reject(new Error(`Unexpected call #${callCount}: ${name}`));
              }),
            };
            await timedOutMethod.run();
          },
          { keepSession: true, skipInitialize: true }
        )
      ).rejects.toMatchObject({ name: 'ProtocolV2LinkError', code: 'response-timeout' });

      expect(askPinTimeouts).toEqual([150]);
      expect(release).toHaveBeenCalledWith('usb-session-1', false, false);
      expect(usbDevice.hasDeviceAcquire()).toBe(false);
      expect(usbDevice.commands?.disposed).toBe(true);

      await expect(
        usbDevice.run(() => Promise.resolve(), { keepSession: true, skipInitialize: true })
      ).resolves.toBeUndefined();
      expect(acquire).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      getSettingsSpy.mockRestore();
    }
  });
});

describe('server-signed theme bundle', () => {
  function fixture(name: string, value: string) {
    const bytes = buildPro2HostAssetPackage([{ name, data: encodeUtf8(value) }]);
    // Simulate signature metadata only. Signature verification belongs to firmware.
    bytes[0x400] = 7;
    return { packageBase64: Buffer.from(bytes).toString('base64') };
  }
  const theme = fixture(
    'theme.json',
    JSON.stringify({ ...metadata, files: [], options: { portfolio_gradient: false } })
  );
  const portfolio = fixture('portfolio.json', '{}');
  function setup(
    params: Record<string, unknown> = {},
    options: Parameters<typeof createThemeDeviceMock>[0] = {}
  ) {
    const mock = createThemeDeviceMock({
      supportedMessages: [60411, 60412, 60804, 60805, 61400],
      ...options,
    });
    const method = new DeviceApplyThemeBundle({
      id: 1,
      payload: {
        method: 'deviceApplyThemeBundle',
        ...metadata,
        theme,
        portfolio,
        portfolioGradient: false,
        expectedPortfolioHash: '01'.repeat(64),
        ...params,
      },
    });
    method.init();
    method.postMessage = jest.fn();
    method.device = mock.device as unknown as Device;
    return { method, ...mock };
  }

  test('forwards unchanged signed bytes, confirming the GUID before staging Portfolio', async () => {
    const { method, writes, calls } = setup();
    await expect(method.run()).resolves.toEqual({
      themeGuid: metadata.guid,
      portfolioStatus: 'updated',
    });
    for (const [path, expected] of [
      [packagePath, theme],
      ['vol1:/portfolio/portfolio.okpkg.pending', portfolio],
    ] as const) {
      expect(
        Buffer.concat(writes.filter(item => item.path === path).map(item => item.data)).toString(
          'base64'
        )
      ).toBe(expected.packageBase64);
    }
    expect(calls.findIndex(call => call.name === 'DeviceSettingsSet')).toBeLessThan(
      calls.findIndex(call => call.name === 'FilesystemFileRead')
    );
    expect(calls[calls.length - 1].name).toBe('PortfolioUpdate');
  });

  test.each([
    { theme: portfolio },
    { portfolio: theme },
    { portfolio: fixture('portfolio.json', 'A'.repeat(16 * 1024 + 1)) },
    { portfolioGradient: true },
    { version: '2.0' },
    { theme: { packageBase64: 'bad' } },
  ])('rejects invalid bundles before writing', async params => {
    const { method, writes } = setup(params);
    await expect(method.run()).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });

  test('does not overwrite a newer snapshot or an active theme', async () => {
    const { method, writes } = setup(
      { expectedPortfolioHash: '02'.repeat(64) },
      { initialThemeGuid: metadata.guid }
    );
    await expect(method.run()).resolves.toMatchObject({ portfolioStatus: 'stale' });
    expect(writes).toHaveLength(0);
  });

  test('only retries Portfolio for an active theme', async () => {
    const { method, writes } = setup({}, { initialThemeGuid: metadata.guid });
    await expect(method.run()).resolves.toMatchObject({ portfolioStatus: 'updated' });
    expect(writes.every(write => write.path.endsWith('.pending'))).toBe(true);
  });

  test('does not write Portfolio when readback fails', async () => {
    const { method, writes } = setup({}, { failRefresh: true });
    await expect(method.run()).resolves.toMatchObject({ portfolioStatus: 'unconfirmed' });
    expect(writes.every(write => write.path === packagePath)).toBe(true);
  });

  test('applies a theme with no synchronized Portfolio', async () => {
    const { method, writes } = setup({ portfolio: null });
    await expect(method.run()).resolves.toMatchObject({ portfolioStatus: 'not-requested' });
    expect(writes.every(write => write.path === packagePath)).toBe(true);
  });

  test('restores built-in colors only after an empty GUID is confirmed', async () => {
    const { method, writes } = setup(
      { guid: '', theme: null },
      { initialThemeGuid: metadata.guid, refreshedThemeGuid: '' }
    );
    await expect(method.run()).resolves.toEqual({ themeGuid: '', portfolioStatus: 'updated' });
    expect(writes.every(write => write.path.endsWith('.pending'))).toBe(true);
  });
});
