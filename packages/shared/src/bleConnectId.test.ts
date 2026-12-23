import {
  isCaseInsensitiveBleConnectId,
  isSameBleConnectId,
  normalizeBleConnectId,
} from './bleConnectId';

describe('bleConnectId helpers', () => {
  const IOS_UUID_UPPER = 'BF0BB072-1234-5678-9ABC-DEF01234C554';
  const IOS_UUID_LOWER = 'bf0bb072-1234-5678-9abc-def01234c554';
  const ANDROID_MAC_UPPER = 'AA:BB:CC:DD:EE:FF';
  const ANDROID_MAC_LOWER = 'aa:bb:cc:dd:ee:ff';
  const NOBLE_MACOS_LOWER = 'bf0bb072123456789abcdef01234c554';
  const NOBLE_MACOS_UPPER = 'BF0BB072123456789ABCDEF01234C554';
  const NOBLE_WIN_LOWER = 'aabbccddeeff';
  const NOBLE_WIN_UPPER = 'AABBCCDDEEFF';
  const WEBBLE_BASE64_A = 'AbCdEf0123456789+/==';
  const WEBBLE_BASE64_B = 'abcdef0123456789+/==';

  describe('isCaseInsensitiveBleConnectId', () => {
    test.each([
      IOS_UUID_UPPER,
      IOS_UUID_LOWER,
      `  ${IOS_UUID_LOWER}  `,
      ANDROID_MAC_UPPER,
      ANDROID_MAC_LOWER,
      NOBLE_MACOS_LOWER,
      NOBLE_MACOS_UPPER,
      NOBLE_WIN_LOWER,
      NOBLE_WIN_UPPER,
      '0123456789abcdef',
    ])('accepts recognized BLE locator %p', id => {
      expect(isCaseInsensitiveBleConnectId(id)).toBe(true);
      expect(isCaseInsensitiveBleConnectId(id, { commType: 'ble' })).toBe(true);
      expect(isCaseInsensitiveBleConnectId(id, { commType: 'electron-ble' })).toBe(true);
    });

    test.each([
      WEBBLE_BASE64_A,
      WEBBLE_BASE64_B,
      'aBcDeFgHiJkLmNoPqRsTuQ==',
      '',
      '   ',
      '00000000-0000-0000-0000-000000000000',
      '00:00:00:00:00:00',
      '000000000000',
      '00000000000000000000000000000000',
      'usb-1209-4f4c-onekey',
      'PRO2SERIAL1234',
      'connected-neo',
      'abcdef12345', // 11 hex chars (< 12)
      '0123456789abcdef0123456789abcdef0', // 33 hex chars (> 32)
      'AA-BB-CC-DD-EE-FF',
    ])('rejects non-BLE, WebBLE Base64, empty, or placeholder %p', id => {
      expect(isCaseInsensitiveBleConnectId(id)).toBe(false);
    });

    test('rejects non-BLE and webble commTypes even for hex-shaped IDs', () => {
      expect(isCaseInsensitiveBleConnectId(IOS_UUID_UPPER, { commType: 'webble' })).toBe(false);
      expect(isCaseInsensitiveBleConnectId(NOBLE_WIN_LOWER, { commType: 'webble' })).toBe(false);
      expect(isCaseInsensitiveBleConnectId(NOBLE_WIN_LOWER, { commType: 'webusb' })).toBe(false);
      expect(isCaseInsensitiveBleConnectId(NOBLE_WIN_LOWER, { commType: 'usb' })).toBe(false);
      expect(isCaseInsensitiveBleConnectId(NOBLE_WIN_LOWER, { commType: 'bridge' })).toBe(false);
    });
  });

  describe('normalizeBleConnectId', () => {
    test('normalizes recognized BLE locators to requested case and trims whitespace', () => {
      expect(normalizeBleConnectId(` ${IOS_UUID_LOWER} `, 'upper')).toBe(IOS_UUID_UPPER);
      expect(normalizeBleConnectId(` ${IOS_UUID_UPPER} `, 'lower')).toBe(IOS_UUID_LOWER);
      expect(normalizeBleConnectId(IOS_UUID_UPPER)).toBe(IOS_UUID_LOWER);

      expect(normalizeBleConnectId(ANDROID_MAC_LOWER, 'upper')).toBe(ANDROID_MAC_UPPER);
      expect(normalizeBleConnectId(ANDROID_MAC_UPPER, 'lower')).toBe(ANDROID_MAC_LOWER);

      expect(normalizeBleConnectId(NOBLE_MACOS_UPPER, 'lower')).toBe(NOBLE_MACOS_LOWER);
      expect(normalizeBleConnectId(NOBLE_WIN_LOWER, 'upper')).toBe(NOBLE_WIN_UPPER);
    });

    test('leaves WebBLE Base64, USB paths, arbitrary strings, and placeholders untouched (trimmed)', () => {
      expect(normalizeBleConnectId(` ${WEBBLE_BASE64_A} `, 'lower')).toBe(WEBBLE_BASE64_A);
      expect(normalizeBleConnectId(` ${WEBBLE_BASE64_A} `, 'upper')).toBe(WEBBLE_BASE64_A);
      expect(normalizeBleConnectId(' usb-1209-4f4c-OneKey ', 'lower')).toBe('usb-1209-4f4c-OneKey');
      expect(normalizeBleConnectId(' connected-neo ', 'upper')).toBe('connected-neo');
      expect(normalizeBleConnectId(' 00000000-0000-0000-0000-000000000000 ', 'upper')).toBe(
        '00000000-0000-0000-0000-000000000000'
      );
      expect(normalizeBleConnectId('   ', 'upper')).toBe('');
      expect(normalizeBleConnectId(NOBLE_WIN_UPPER, 'lower', { commType: 'webble' })).toBe(
        NOBLE_WIN_UPPER
      );
    });
  });

  describe('isSameBleConnectId', () => {
    test('matches recognized BLE locators case-insensitively', () => {
      expect(isSameBleConnectId(IOS_UUID_UPPER, IOS_UUID_LOWER)).toBe(true);
      expect(isSameBleConnectId(` ${IOS_UUID_UPPER}`, `${IOS_UUID_LOWER} `)).toBe(true);
      expect(isSameBleConnectId(ANDROID_MAC_UPPER, ANDROID_MAC_LOWER)).toBe(true);
      expect(isSameBleConnectId(NOBLE_MACOS_UPPER, NOBLE_MACOS_LOWER)).toBe(true);
      expect(isSameBleConnectId(NOBLE_WIN_UPPER, NOBLE_WIN_LOWER)).toBe(true);
      expect(isSameBleConnectId(IOS_UUID_UPPER, NOBLE_MACOS_LOWER)).toBe(false);
    });

    test('keeps WebBLE Base64 and non-BLE identifiers strictly case-sensitive', () => {
      expect(isSameBleConnectId(WEBBLE_BASE64_A, WEBBLE_BASE64_B)).toBe(false);
      expect(isSameBleConnectId(WEBBLE_BASE64_A, WEBBLE_BASE64_A)).toBe(true);
      expect(isSameBleConnectId(WEBBLE_BASE64_A, ` ${WEBBLE_BASE64_A} `)).toBe(true);
      expect(isSameBleConnectId(NOBLE_WIN_UPPER, NOBLE_WIN_LOWER, { commType: 'webble' })).toBe(
        false
      );
      expect(isSameBleConnectId(NOBLE_WIN_LOWER, NOBLE_WIN_LOWER, { commType: 'webble' })).toBe(
        true
      );
      expect(isSameBleConnectId('usb-device-A', 'usb-device-a')).toBe(false);
      expect(isSameBleConnectId('usb-device-A', 'usb-device-A')).toBe(true);
    });

    test('returns false for empty, whitespace, missing, and zero-filled placeholders', () => {
      expect(isSameBleConnectId('', '')).toBe(false);
      expect(isSameBleConnectId('   ', '   ')).toBe(false);
      expect(isSameBleConnectId(undefined, undefined)).toBe(false);
      expect(isSameBleConnectId(null, IOS_UUID_UPPER)).toBe(false);
      expect(
        isSameBleConnectId(
          '00000000-0000-0000-0000-000000000000',
          '00000000-0000-0000-0000-000000000000'
        )
      ).toBe(false);
      expect(isSameBleConnectId('00:00:00:00:00:00', '00:00:00:00:00:00')).toBe(false);
      expect(isSameBleConnectId('000000000000', '000000000000')).toBe(false);
      expect(
        isSameBleConnectId('00000000000000000000000000000000', '00000000000000000000000000000000')
      ).toBe(false);
    });
  });
});
