import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { Device } from '../src/device/Device';
import { initCore } from '../src/core';
import PreInitialize from '../src/api/device/PreInitialize';
import { DataManager } from '../src/data-manager';
import { IFRAME } from '../src/events';

import type Core from '../src/core';

jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

describe('preInitialize', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('matches pre-initialized state by passphraseState only', () => {
    const device = Object.create(Device.prototype) as Device;

    device.markPreInitialized({
      passphraseState: 'passphrase-state',
    });

    expect(
      device.isPreInitializeMetaMatch({
        passphraseState: 'passphrase-state',
      })
    ).toBe(true);
  });

  it('cleans request lifecycle when preInitialize is acknowledged without connectId', async () => {
    const core: Core = initCore();
    const disposeSpy = jest.spyOn(PreInitialize.prototype, 'dispose');

    try {
      const response = await core.handleMessage({
        id: 1001,
        type: IFRAME.CALL,
        payload: {
          method: 'preInitialize',
        },
      } as any);

      expect(response).toMatchObject({
        success: true,
        payload: true,
      });
      expect((core as any).tracingContext.activeRequests.has(1001)).toBe(false);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      core.dispose();
    }
  });

  it('clears pre-initialized state on Protocol V1 user cancel, external cancel, disconnect, and run failure', async () => {
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native' as never);

    const createV1Device = () => {
      const device = Device.fromDescriptor({
        id: 'classic1s-ble-id',
        path: 'classic1s-ble-id',
        name: 'K3022',
      } as any);
      device.protocolType = 'V1';
      device.commands = {
        disposed: false,
        dispose: jest.fn().mockResolvedValue(undefined),
        cancel: jest.fn().mockResolvedValue(undefined),
      } as any;
      device.deviceConnector = {
        disconnect: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(true),
      } as any;
      device.markPreInitialized({ passphraseState: 'state-1' });
      expect(device.isPreInitializedValid(20000)).toBe(true);
      return device;
    };

    const userCancelDevice = createV1Device();
    await userCancelDevice.interruptionFromUser();
    expect(userCancelDevice.isPreInitializedValid(20000)).toBe(false);

    const outsideCancelDevice = createV1Device();
    await outsideCancelDevice.interruptionFromOutside();
    expect(outsideCancelDevice.isPreInitializedValid(20000)).toBe(false);

    const disconnectedDevice = createV1Device();
    disconnectedDevice.markTransportDisconnected();
    expect(disconnectedDevice.isPreInitializedValid(20000)).toBe(false);

    const failedRunDevice = createV1Device();
    await expect(
      failedRunDevice.run(() =>
        Promise.reject(ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise))
      )
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.BleForceCleanRunPromise });
    expect(failedRunDevice.isPreInitializedValid(20000)).toBe(false);
  });
});
