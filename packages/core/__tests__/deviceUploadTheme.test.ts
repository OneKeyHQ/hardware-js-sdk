import { EDeviceType, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType, ProtocolV2LinkError } from '@onekeyfe/hd-transport';
import { encode as encodeJpeg } from 'jpeg-js';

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
import { encodeUtf8 } from '../src/utils/pro2HostAssetPackage';
import {
  PRO2_THEME_DIRECTORY,
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_SIZE,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_MANIFEST_PATH,
  PRO2_THEME_PACKAGE_PATH,
} from '../src/utils/pro2Theme';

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
  initialThemePath?: string | null;
  refreshedThemePath?: string | null;
  transportType?: string;
  failRefresh?: boolean;
}) {
  const supportedMessages = options?.supportedMessages ?? [60412, 60805];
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
        themePath: options?.initialThemePath !== undefined ? options.initialThemePath : null,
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
      device.state.settings.themePath =
        options?.refreshedThemePath !== undefined
          ? options.refreshedThemePath
          : PRO2_THEME_MANIFEST_PATH;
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
      { payload: {}, match: /at least one hero icon or portfolio style override/i },
      { payload: { id: 'only-id' }, match: /at least one hero icon or portfolio style override/i },
      { payload: { id: '   ', portfolioGradient: true }, match: /non-empty string/i },
      {
        payload: { portfolioColors: ['#112233', '#445566'] },
        match: /exactly 5 colors/i,
      },
      {
        payload: { portfolioColors: ['#112233', 0x445566, '#xyz000', '#000000', '#ffffff'] },
        match: /RGB888 color/i,
      },
      {
        payload: { portfolioOtherColor: 0x1000000 },
        match: /RGB888 color/i,
      },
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
        payload: { method: 'deviceUploadTheme', ...payload } as any,
      });
      expect(() => method.init()).toThrow(match);
    }

    const resetBadTimeout = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme', timeoutMs: 0 },
    });
    expect(() => resetBadTimeout.init()).toThrow(/positive integer/i);
  });

  test('uploads theme package to vol1:/theme/theme.okpkg, prompts confirmation, and refreshes themePath', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native');
    const scanJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE, 0x22);
    const nftJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE, 0x88);
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        id: 'emerald-pro',
        portfolioColors: ['#10b981', 0x3b82f6, '#f59e0b', '#ec4899', '#8b5cf6'],
        portfolioOtherColor: '#64748b',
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
      refreshedThemePath: PRO2_THEME_MANIFEST_PATH,
    });
    method.device = device as any;

    const res = await method.run();

    expect(writes.length).toBeGreaterThan(1);
    expect(writes[0].path).toBe(PRO2_THEME_PACKAGE_PATH);
    expect(writes[0].overwrite).toBe(true);
    for (const write of writes) {
      expect(write.data.byteLength).toBeLessThanOrEqual(1960);
    }

    const lastCall = calls[calls.length - 1];
    expect(lastCall).toEqual({
      name: 'DeviceSettingsSet',
      params: { settings: { theme_path: PRO2_THEME_PACKAGE_PATH } },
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
      path: PRO2_THEME_PACKAGE_PATH,
      themePath: PRO2_THEME_MANIFEST_PATH,
      size: writes[0].total_size,
      entries: [
        'theme.json',
        PRO2_THEME_HERO_ICON_FILES.scan,
        PRO2_THEME_HERO_ICON_FILES.nftGallery,
      ],
      manifest: {
        v: 1,
        id: 'emerald-pro',
        portfolioColors: [0x10b981, 0x3b82f6, 0xf59e0b, 0xec4899, 0x8b5cf6],
        portfolioOtherColor: 0x64748b,
        portfolioGradient: true,
      },
      message: 'ok',
    });
  });

  test('supports hero-icon-only theme packages where firmware reports vol1:/theme', async () => {
    const iconJpeg = createJpegBase64(PRO2_THEME_HERO_ICON_SIZE, PRO2_THEME_HERO_ICON_SIZE);
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        heroIcons: { tips: iconJpeg },
      },
    });
    method.postMessage = jest.fn();
    method.init();

    const { device } = createThemeDeviceMock({
      refreshedThemePath: PRO2_THEME_DIRECTORY,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res.entries).toEqual([PRO2_THEME_HERO_ICON_FILES.tips]);
    expect(res.manifest).toBeUndefined();
    expect(res.themePath).toBe(PRO2_THEME_DIRECTORY);
  });

  test('does not replay or reject upload when post-apply settings refresh fails, and returns null themePath', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
    const method = new DeviceUploadTheme({
      id: 1,
      payload: {
        method: 'deviceUploadTheme',
        portfolioGradient: false,
      },
    });
    method.postMessage = jest.fn();
    method.init();

    const { device } = createThemeDeviceMock({
      initialThemePath: 'vol1:/theme/old.json',
      failRefresh: true,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res.themePath).toBeNull();
    expect(res.path).toBe(PRO2_THEME_PACKAGE_PATH);
    expect(warn).toHaveBeenCalled();
  });

  test('rejects theme upload/reset before transport writes when firmware lacks required messages', async () => {
    const upload = new DeviceUploadTheme({
      id: 1,
      payload: { method: 'deviceUploadTheme', portfolioGradient: true },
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
      payload: { method: 'deviceUploadTheme', portfolioGradient: true },
    });
    const postMessage = jest.fn();
    method.postMessage = postMessage;
    method.init();

    const { device, typedCall } = createThemeDeviceMock();
    typedCall.mockRejectedValueOnce(new Error('write failure'));
    method.device = device as any;

    await expect(method.run()).rejects.toThrow('write failure');
    expect(typedCall.mock.calls.some(([name]: [string]) => name === 'DeviceSettingsSet')).toBe(
      false
    );
    expect(postMessage.mock.calls.some(([msg]) => msg.type === UI_REQUEST.REQUEST_BUTTON)).toBe(
      false
    );
  });

  test('DeviceResetTheme clears theme_path with empty string and refreshes device state', async () => {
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
      initialThemePath: PRO2_THEME_MANIFEST_PATH,
      refreshedThemePath: '',
    });
    method.device = device as any;

    const res = await method.run();
    expect(calls).toEqual([
      { name: 'DeviceSettingsSet', params: { settings: { theme_path: '' } } },
    ]);
    expect(device.refreshProtocolV2SettingsAfterMutation).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      themePath: '',
      message: 'ok',
    });
  });

  test('DeviceResetTheme warns and returns null themePath if readback fails after confirmed reset', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});
    const method = new DeviceResetTheme({
      id: 1,
      payload: { method: 'deviceResetTheme' },
    });
    method.init();

    const { device } = createThemeDeviceMock({
      initialThemePath: PRO2_THEME_MANIFEST_PATH,
      failRefresh: true,
    });
    method.device = device as any;

    const res = await method.run();
    expect(res).toEqual({
      themePath: null,
      message: 'ok',
    });
    expect(warn).toHaveBeenCalled();
  });

  test('invalidates cached themePath via settings-write before readback in reset and upload even if DeviceSettingsGet fails or omits theme_path', async () => {
    const warn = jest.spyOn(getLogger(LoggerNames.Method), 'warn').mockImplementation(() => {});

    const runWithStore = async (action: 'reset' | 'upload', omitThemePathOnReadback = false) => {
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
          themePath: PRO2_THEME_MANIFEST_PATH,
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
            supported_messages: [60412, 60805],
          })
        ),
        refreshProtocolV2SettingsAfterMutation: jest.fn(() => {
          expect(store.getState()?.settings.themePath).toBeNull();
          if (!omitThemePathOnReadback) {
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
              payload: { method: 'deviceUploadTheme', portfolioGradient: false },
            });
      method.postMessage = jest.fn();
      method.init();
      method.device = deviceMock;

      const res = await method.run();
      return { res, store, updateSpy };
    };

    const resetTimeout = await runWithStore('reset', false);
    expect(resetTimeout.res).toEqual({ themePath: null, message: 'ok' });
    expect(resetTimeout.updateSpy).toHaveBeenCalledWith(
      { settings: { themePath: null } },
      'settings-write'
    );
    const resetState = resetTimeout.store.getState();
    expect(resetState?.settings.themePath).toBeNull();
    expect(resetState).toBeDefined();
    if (resetState) {
      expect(projectFeatures(resetState).themePath).toBeNull();
    }
    expect(warn).toHaveBeenCalled();

    const uploadTimeout = await runWithStore('upload', false);
    expect((uploadTimeout.res as any).themePath).toBeNull();
    expect(uploadTimeout.updateSpy).toHaveBeenCalledWith(
      { settings: { themePath: null } },
      'settings-write'
    );
    const uploadState = uploadTimeout.store.getState();
    expect(uploadState?.settings.themePath).toBeNull();
    expect(uploadState).toBeDefined();
    if (uploadState) {
      expect(projectFeatures(uploadState).themePath).toBeNull();
    }

    const omittedThemePath = await runWithStore('reset', true);
    expect(omittedThemePath.res).toEqual({ themePath: null, message: 'ok' });
    const omittedState = omittedThemePath.store.getState();
    expect(omittedState?.settings.themePath).toBeNull();
    expect(omittedState).toBeDefined();
    if (omittedState) {
      expect(projectFeatures(omittedState).themePath).toBeNull();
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
      expect(writeCall?.timeoutMs).toBeLessThanOrEqual(200);
      expect(setCall?.timeoutMs).toBeLessThan(Number(writeCall?.timeoutMs));
      expect(res.themePath).toBeNull();
      expect(warn).toHaveBeenCalled();

      // When total write time already exceeds timeoutMs, confirmation never starts.
      observedTimeouts.length = 0;
      const expiredMethod = new DeviceUploadTheme({
        id: 2,
        payload: {
          method: 'deviceUploadTheme',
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
    themePath?: string | null;
    manifestBytes?: Uint8Array | null;
    ble?: boolean;
    unlockResultUnlocked?: boolean;
  }) {
    const supportedMessages = options?.supportedMessages ?? [60411, 60802, 60804];
    const mode = options?.mode ?? 'normal';
    let unlocked = options?.unlocked ?? true;
    const themePath =
      options?.themePath !== undefined ? options.themePath : PRO2_THEME_MANIFEST_PATH;
    const manifestBytes =
      options?.manifestBytes !== undefined
        ? options.manifestBytes
        : encodeUtf8(
            JSON.stringify({
              v: 1,
              id: 'softies',
              portfolioColors: [0xf6afc8, 0xc0adf9, 0xe683ad, 0xeedffe, 0x9b82db],
              portfolioOtherColor: 0x9d93a8,
              portfolioGradient: true,
            })
          );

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
        settings: { themePath },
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
      themePath: '',
    });
    const method = new DeviceGetTheme({ id: 1, payload: { method: 'deviceGetTheme' } });
    method.init();
    method.device = device as any;

    await expect(method.run()).resolves.toEqual({
      active: false,
      themePath: null,
      themeId: null,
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
      themePath: PRO2_THEME_MANIFEST_PATH,
      themeId: null,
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
      themePath: PRO2_THEME_MANIFEST_PATH,
      themeId: 'softies',
      manifest: {
        v: 1,
        id: 'softies',
        portfolioColors: [0xf6afc8, 0xc0adf9, 0xe683ad, 0xeedffe, 0x9b82db],
        portfolioOtherColor: 0x9d93a8,
        portfolioGradient: true,
      },
      manifestPresent: true,
      unlocked: true,
    });
  });

  test('reads chunked theme.json over BLE and handles missing or invalid manifests gracefully', async () => {
    const largeManifest = encodeUtf8(
      JSON.stringify({
        v: 1,
        id: 'custom-ble-theme',
        portfolioColors: [0x111111, 0x222222, 0x333333, 0x444444, 0x555555],
        note: 'x'.repeat(1100),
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
    expect(bleRes.themeId).toBe('custom-ble-theme');
    expect(bleRes.manifestPresent).toBe(true);
    expect(bleMock.typedCall).toHaveBeenCalledWith(
      'FilesystemPathInfoQuery',
      'FilesystemPathInfo',
      {
        path: PRO2_THEME_MANIFEST_PATH,
      }
    );
    expect(bleMock.typedCall).toHaveBeenNthCalledWith(2, 'FilesystemFileRead', 'FilesystemFile', {
      file: { path: PRO2_THEME_MANIFEST_PATH, offset: 0, total_size: 0 },
      chunk_len: 900,
      ui_percentage: 0,
    });
    expect(bleMock.typedCall).toHaveBeenNthCalledWith(3, 'FilesystemFileRead', 'FilesystemFile', {
      file: { path: PRO2_THEME_MANIFEST_PATH, offset: 900, total_size: 0 },
      chunk_len: largeManifest.byteLength - 900,
      ui_percentage: 100,
    });

    const missingMock = createGetThemeDeviceMock({ unlocked: true, manifestBytes: null });
    const missingMethod = new DeviceGetTheme({ id: 2, payload: { method: 'deviceGetTheme' } });
    missingMethod.init();
    missingMethod.device = missingMock.device as any;
    await expect(missingMethod.run()).resolves.toEqual({
      active: true,
      themePath: PRO2_THEME_MANIFEST_PATH,
      themeId: null,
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
      themePath: PRO2_THEME_MANIFEST_PATH,
      themeId: null,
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
      expect(res).toEqual({ themePath: null, message: 'ok' });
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

  test('skips PIN unlock and manifest reads for icon-only themes reporting the directory path', async () => {
    const lockedMock = createGetThemeDeviceMock({
      unlocked: false,
      themePath: PRO2_THEME_DIRECTORY,
    });
    const postMessage = jest.fn();
    const lockedMethod = new DeviceGetTheme({
      id: 1,
      payload: { method: 'deviceGetTheme', unlockOnLocked: true, timeoutMs: 30_000 },
    });
    lockedMethod.postMessage = postMessage;
    lockedMethod.init();
    lockedMethod.device = lockedMock.device as any;

    await expect(lockedMethod.run()).resolves.toEqual({
      active: true,
      themePath: PRO2_THEME_DIRECTORY,
      themeId: null,
      manifest: null,
      manifestPresent: false,
      unlocked: false,
    });
    expect(lockedMock.unlockDevice).not.toHaveBeenCalled();
    expect(lockedMock.typedCall).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();

    const unlockedMock = createGetThemeDeviceMock({
      unlocked: true,
      themePath: PRO2_THEME_DIRECTORY,
    });
    const unlockedMethod = new DeviceGetTheme({
      id: 2,
      payload: { method: 'deviceGetTheme', unlockOnLocked: true },
    });
    unlockedMethod.init();
    unlockedMethod.device = unlockedMock.device as any;

    await expect(unlockedMethod.run()).resolves.toEqual({
      active: true,
      themePath: PRO2_THEME_DIRECTORY,
      themeId: null,
      manifest: null,
      manifestPresent: false,
      unlocked: true,
    });
    expect(unlockedMock.unlockDevice).not.toHaveBeenCalled();
    expect(unlockedMock.typedCall).not.toHaveBeenCalled();

    const unsupportedReadMock = createGetThemeDeviceMock({
      unlocked: false,
      themePath: PRO2_THEME_MANIFEST_PATH,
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
      themePath: PRO2_THEME_MANIFEST_PATH,
      themeId: null,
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
                  return Promise.resolve({ message: { theme_path: PRO2_THEME_MANIFEST_PATH } });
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
