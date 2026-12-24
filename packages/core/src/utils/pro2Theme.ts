import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { buildPro2HostAssetPackage, decodeUtf8, encodeUtf8 } from './pro2HostAssetPackage';
import { encodePro2Image } from './pro2Wallpaper';

import type { Pro2HostAssetPackageEntry } from './pro2HostAssetPackage';

export const PRO2_THEME_DIRECTORY = 'vol1:/theme';
export const PRO2_THEME_MANIFEST_NAME = 'theme.json';
export const PRO2_THEME_MANIFEST_MAX_SIZE = 4096;
export const PRO2_THEME_PACKAGE_MAX_SIZE = 1536 * 1024;
export const PRO2_THEME_HERO_ICON_WIDTH = 255;
export const PRO2_THEME_HERO_ICON_HEIGHT = 255;
export const PRO2_THEME_HERO_ICON_SIZE = 255;
export const PRO2_THEME_HERO_ICON_RADIUS = 40;
export const PRO2_THEME_HERO_ICON_STRIDE = 512;
export const PRO2_THEME_HERO_ICON_FILE_SIZE =
  12 + PRO2_THEME_HERO_ICON_STRIDE * PRO2_THEME_HERO_ICON_HEIGHT;

export const PRO2_THEME_HERO_ICON_FILES = {
  securityKeys: 'hero_icons/hero_icon_security_keys.bin',
  receive: 'hero_icons/hero_icon_receive.bin',
  connectWallet: 'hero_icons/hero_icon_connect_wallet.bin',
  scan: 'hero_icons/hero_icon_scan.bin',
  nftGallery: 'hero_icons/hero_icon_nft_gallery_1.bin',
  settings: 'hero_icons/hero_icon_settings.bin',
  backUp: 'hero_icons/hero_icon_back_up.bin',
  findMy: 'hero_icons/hero_icon_find_my.bin',
  tips: 'hero_icons/hero_icon_tips.bin',
} as const;

export type Pro2ThemeHeroIconKey = keyof typeof PRO2_THEME_HERO_ICON_FILES;

export type Pro2ThemeManifest = {
  guid: string;
  name: string;
  version: string;
  files: string[];
  options?: { portfolio_gradient?: boolean };
};

export type Pro2ThemeManifestInput = {
  guid: string;
  name: string;
  version: string;
  portfolioGradient?: boolean;
};

export type Pro2ThemeHeroIconsEncodedInput = Partial<Record<Pro2ThemeHeroIconKey, Uint8Array>>;

export type Pro2ThemePackageFromEncodedIconsInput = Pro2ThemeManifestInput & {
  heroIcons?: Pro2ThemeHeroIconsEncodedInput;
};

const LVGL_IMAGE_HEADER_MAGIC = 0x19;
const LVGL_COLOR_FORMAT_RGB565 = 0x12;

function invalidParameter(message: string): Error {
  return ERRORS.TypedError(HardwareErrorCode.CallMethodInvalidParameter, message);
}

export function isPro2ThemeGuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

export function getPro2ThemePackagePath(guid: string): string {
  if (!isPro2ThemeGuid(guid)) {
    throw invalidParameter('Parameter [guid] must be a canonical lowercase UUID.');
  }
  return `${PRO2_THEME_DIRECTORY}/theme_${guid}.okpkg`;
}

export function encodePro2ThemeHeroIcon(rgba: Uint8Array | ArrayBuffer): Uint8Array {
  const { data, colorFormat } = encodePro2Image({
    width: PRO2_THEME_HERO_ICON_WIDTH,
    height: PRO2_THEME_HERO_ICON_HEIGHT,
    rgba,
    alphaMode: 'black-background',
  });
  if (colorFormat !== 'RGB565' || data.byteLength !== PRO2_THEME_HERO_ICON_FILE_SIZE) {
    throw invalidParameter(
      `Encoded hero icon must be uncompressed RGB565 (${PRO2_THEME_HERO_ICON_FILE_SIZE} bytes).`
    );
  }
  return data;
}

function assertValidPro2ThemeHeroIconBinary(data: unknown, key: Pro2ThemeHeroIconKey): Uint8Array {
  if (!(data instanceof Uint8Array) || data.byteLength !== PRO2_THEME_HERO_ICON_FILE_SIZE) {
    throw invalidParameter(
      `Parameter [heroIcons.${key}] must encode to ${PRO2_THEME_HERO_ICON_FILE_SIZE} bytes.`
    );
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const colorFormat = data[1];
  const flags = view.getUint16(2, true);
  const width = view.getUint16(4, true);
  const height = view.getUint16(6, true);
  const stride = view.getUint16(8, true);

  if (
    data[0] !== LVGL_IMAGE_HEADER_MAGIC ||
    colorFormat !== LVGL_COLOR_FORMAT_RGB565 ||
    flags !== 0 ||
    width !== PRO2_THEME_HERO_ICON_WIDTH ||
    height !== PRO2_THEME_HERO_ICON_HEIGHT ||
    stride !== PRO2_THEME_HERO_ICON_STRIDE ||
    view.getUint16(10, true) !== 0
  ) {
    throw invalidParameter(
      `Parameter [heroIcons.${key}] must be a valid ${PRO2_THEME_HERO_ICON_WIDTH}x${PRO2_THEME_HERO_ICON_HEIGHT} LVGL RGB565 image.`
    );
  }

  return data;
}

function validText(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    encodeUtf8(value).length <= limit
  );
}

export function buildPro2ThemeManifest(input: Pro2ThemeManifestInput, files: string[] = []) {
  const { guid, name, version, portfolioGradient } = input;
  if (!isPro2ThemeGuid(guid)) {
    throw invalidParameter('Parameter [guid] must be a canonical lowercase UUID.');
  }
  if (!validText(name, 64) || !validText(version, 16)) {
    throw invalidParameter(
      'Theme name and version must be non-empty and at most 64 and 16 UTF-8 bytes respectively.'
    );
  }
  if (portfolioGradient !== undefined && typeof portfolioGradient !== 'boolean') {
    throw invalidParameter('Parameter [portfolioGradient] must be a boolean.');
  }
  const manifest: Pro2ThemeManifest = {
    guid,
    name,
    version,
    files,
    ...(portfolioGradient !== undefined
      ? { options: { portfolio_gradient: portfolioGradient } }
      : {}),
  };
  const bytes = encodeUtf8(JSON.stringify(manifest));
  if (bytes.length > PRO2_THEME_MANIFEST_MAX_SIZE) {
    throw invalidParameter('Serialized theme.json exceeds the firmware 4096-byte limit.');
  }
  return { manifest, bytes };
}

export function parsePro2ThemeManifest(input: Uint8Array | string): Pro2ThemeManifest | null {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : input;
  if (!bytes.length || bytes.length > PRO2_THEME_MANIFEST_MAX_SIZE) return null;
  try {
    const manifest: Pro2ThemeManifest = JSON.parse(decodeUtf8(bytes).replace(/^\uFEFF/, ''));
    if (
      !isPro2ThemeGuid(manifest?.guid) ||
      !validText(manifest.name, 64) ||
      !validText(manifest.version, 16) ||
      !Array.isArray(manifest.files) ||
      manifest.files.length >= 64 ||
      !manifest.files.every(file => validText(file, 128)) ||
      new Set(manifest.files).size !== manifest.files.length ||
      (manifest.options !== undefined &&
        (!manifest.options ||
          typeof manifest.options !== 'object' ||
          Array.isArray(manifest.options) ||
          (manifest.options.portfolio_gradient !== undefined &&
            typeof manifest.options.portfolio_gradient !== 'boolean')))
    )
      return null;
    return manifest;
  } catch {
    return null;
  }
}

export function buildPro2ThemePackageFromEncodedIcons(
  input: Pro2ThemePackageFromEncodedIconsInput
): {
  packageData: Uint8Array;
  entries: string[];
  manifest: Pro2ThemeManifest;
} {
  if (input.heroIcons !== undefined) {
    if (
      typeof input.heroIcons !== 'object' ||
      input.heroIcons === null ||
      Array.isArray(input.heroIcons)
    ) {
      throw invalidParameter('Parameter [heroIcons] must be an object.');
    }
    for (const key of Object.keys(input.heroIcons)) {
      if (!Object.prototype.hasOwnProperty.call(PRO2_THEME_HERO_ICON_FILES, key)) {
        throw invalidParameter(`Parameter [heroIcons.${key}] is not a supported theme hero icon.`);
      }
    }
  }

  const packageEntries: Pro2HostAssetPackageEntry[] = [];
  if (input.heroIcons) {
    const keys = Object.keys(PRO2_THEME_HERO_ICON_FILES) as Pro2ThemeHeroIconKey[];
    for (const key of keys) {
      const iconData = input.heroIcons[key];
      if (iconData !== undefined) {
        packageEntries.push({
          name: PRO2_THEME_HERO_ICON_FILES[key],
          data: assertValidPro2ThemeHeroIconBinary(iconData, key),
        });
      }
    }
  }

  const files = packageEntries.map(entry => entry.name);
  const { manifest, bytes } = buildPro2ThemeManifest(input, files);
  if (!files.length && input.portfolioGradient === undefined) {
    throw invalidParameter(
      'Theme package must include at least one hero icon or portfolio gradient setting.'
    );
  }
  const packageData = buildPro2HostAssetPackage([
    { name: PRO2_THEME_MANIFEST_NAME, data: bytes },
    ...packageEntries,
  ]);
  if (packageData.length > PRO2_THEME_PACKAGE_MAX_SIZE) {
    throw invalidParameter('Theme package exceeds the firmware 1536 KiB limit.');
  }
  return { packageData, entries: [PRO2_THEME_MANIFEST_NAME, ...files], manifest };
}
