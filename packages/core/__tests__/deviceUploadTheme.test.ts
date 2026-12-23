import { HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';
import { encode as encodeJpeg } from 'jpeg-js';

import DeviceResetTheme from '../src/api/protocol-v2/DeviceResetTheme';
import DeviceUploadTheme from '../src/api/protocol-v2/DeviceUploadTheme';
import DataManager from '../src/data-manager/DataManager';
import { mapDeviceSettingsToState } from '../src/device/DeviceStateMapper';
import { projectFeatures } from '../src/device/DeviceStateProjector';
import { DeviceStateStore, createEmptyDeviceState } from '../src/device/DeviceStateStore';
import { UI_REQUEST } from '../src/events/ui-request';
import { LoggerNames, getLogger } from '../src/utils';
import {
  PRO2_THEME_DIRECTORY,
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_SIZE,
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
      isProtocolV2BleTransport: () => options?.transportType === 'ble',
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
