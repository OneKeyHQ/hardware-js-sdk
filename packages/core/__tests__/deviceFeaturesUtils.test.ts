import { EDeviceType, EFirmwareType } from '@onekeyfe/hd-shared';

import DataManager from '../src/data-manager/DataManager';
import {
  getFirmwareUpdateFieldArray,
  getSupportProtocolV1MessageSchema,
  supportInputPinOnSoftware,
} from '../src/utils/deviceFeaturesUtils';

import type { Features } from '../src/types';

jest.mock('../src/data/config', () => ({
  getSDKVersion: () => '1.0.0',
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

describe('getSupportProtocolV1MessageSchema', () => {
  test('Classic Pure 在无主固件的 Bootloader 模式下使用当前协议结构', () => {
    const features = {
      deviceType: EDeviceType.ClassicPure,
      bootloaderMode: true,
      firmwarePresent: false,
      firmwareVersion: '2.0.8',
    } as Features;

    const result = getSupportProtocolV1MessageSchema(features);

    expect(result.protocolV1MessageSchema).toBe('v1CurrentSchema');
    expect(result.messages).toBe(DataManager.messages.v1CurrentSchema);
  });

  test('Pro2 never supports entering PIN in software', () => {
    const features = {
      deviceType: EDeviceType.Pro2,
      firmwareVersion: '9.9.9',
    } as Features;

    expect(supportInputPinOnSoftware(features)).toEqual({ support: false });
  });
});

describe('getFirmwareUpdateFieldArray', () => {
  const createTouchFeatures = (onekeyVersion?: string) =>
    ({
      deviceType: EDeviceType.Touch,
      onekey_version: onekeyVersion,
    } as Features);

  test('Touch bootloader update always returns latest firmware-v8 field regardless of MCU version', () => {
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.3.0'), 'bootloader')).toEqual([
      'firmware-v8',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.14.0'), 'bootloader')).toEqual([
      'firmware-v8',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('4.0.0'), 'bootloader')).toEqual([
      'firmware-v8',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('4.12.0'), 'bootloader')).toEqual([
      'firmware-v8',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures(), 'bootloader')).toEqual([
      'firmware-v8',
    ]);
  });

  test('Touch firmware update steps 3.4.0..3.x to 4.0.0 (firmware-v2) before 4.x (firmware-v8)', () => {
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.4.0'), 'firmware')).toEqual([
      'firmware-v2',
      'firmware',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.14.0'), 'firmware')).toEqual([
      'firmware-v2',
      'firmware',
    ]);
  });

  test('Touch firmware update exposes latest firmware-v8 for 4.0.0 and above', () => {
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('4.0.0'), 'firmware')).toEqual([
      'firmware-v8',
      'firmware',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('4.12.0'), 'firmware')).toEqual([
      'firmware-v8',
      'firmware',
    ]);
  });

  test('Touch firmware update preserves existing behavior for < 3.0.0 and [3.0.0, 3.4.0)', () => {
    expect(getFirmwareUpdateFieldArray(createTouchFeatures(), 'firmware')).toEqual([
      'firmware-v8',
      'firmware-v2',
      'firmware',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('2.5.0'), 'firmware')).toEqual([
      'firmware-v8',
      'firmware-v2',
      'firmware',
    ]);
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.3.0'), 'firmware')).toEqual([
      'firmware',
    ]);
  });

  test('Touch BLE update returns ble field', () => {
    expect(getFirmwareUpdateFieldArray(createTouchFeatures('3.14.0'), 'ble')).toEqual(['ble']);
  });

  test('DataManager.getSysResourcesLatestRelease skips incompatible Touch incremental archives below fullResourceRange[0]', () => {
    const originalTouchMap = DataManager.deviceMap.touch;
    try {
      DataManager.deviceMap.touch = {
        'firmware-v2': [
          {
            required: false,
            version: [4, 0, 0],
            url: 'https://example.com/touch-4.0.0.bin',
            resource: 'https://example.com/res-4.0.0.zip',
            fullResource: 'https://example.com/full-4.0.0.zip',
            fullResourceRange: ['3.5.0', '4.0.0'],
            fingerprint: '',
            changelog: { 'zh-CN': '', 'en-US': '' },
          },
        ],
        'firmware-v8': [
          {
            required: false,
            version: [4, 12, 0],
            url: 'https://example.com/touch-4.12.0.bin',
            resource: 'https://example.com/res-4.0.0-4.12.0.zip',
            fullResource: 'https://example.com/full-4.12.0.zip',
            fullResourceRange: ['3.5.0', '4.0.0'],
            fingerprint: '',
            changelog: { 'zh-CN': '', 'en-US': '' },
          },
        ],
        ble: [],
      } as any;

      expect(
        DataManager.getSysResourcesLatestRelease({
          features: createTouchFeatures('3.4.0'),
          firmwareType: EFirmwareType.Universal,
        })
      ).toBeUndefined();

      expect(
        DataManager.getSysResourcesLatestRelease({
          features: createTouchFeatures('4.0.0'),
          firmwareType: EFirmwareType.Universal,
        })
      ).toBe('https://example.com/res-4.0.0-4.12.0.zip');
    } finally {
      DataManager.deviceMap.touch = originalTouchMap;
    }
  });
});
