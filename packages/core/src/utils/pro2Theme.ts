import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { buildPro2HostAssetPackage, decodeUtf8, encodeUtf8 } from './pro2HostAssetPackage';
import { encodePro2Image } from './pro2Wallpaper';

import type { Pro2HostAssetPackageEntry } from './pro2HostAssetPackage';

export const PRO2_THEME_DIRECTORY = 'vol1:/theme';
export const PRO2_THEME_PACKAGE_NAME = 'theme.okpkg';
export const PRO2_THEME_PACKAGE_PATH = `${PRO2_THEME_DIRECTORY}/${PRO2_THEME_PACKAGE_NAME}`;
export const PRO2_THEME_MANIFEST_NAME = 'theme.json';
export const PRO2_THEME_MANIFEST_PATH = `${PRO2_THEME_DIRECTORY}/${PRO2_THEME_MANIFEST_NAME}`;
export const PRO2_THEME_SCHEMA_VERSION = 1;
export const PRO2_THEME_MANIFEST_MAX_SIZE = 2048;
export const PRO2_THEME_PORTFOLIO_COLOR_COUNT = 5;
export const PRO2_THEME_RGB888_MAX = 0xffffff;
export const PRO2_THEME_HERO_ICON_WIDTH = 255;
export const PRO2_THEME_HERO_ICON_HEIGHT = 255;
export const PRO2_THEME_HERO_ICON_SIZE = 255;
export const PRO2_THEME_HERO_ICON_RADIUS = 40;
export const PRO2_THEME_HERO_ICON_STRIDE = 512;
export const PRO2_THEME_HERO_ICON_FILE_SIZE =
  12 + PRO2_THEME_HERO_ICON_STRIDE * PRO2_THEME_HERO_ICON_HEIGHT;
export const PRO2_THEME_BLE_CHUNK_SIZE = 1960;

export const PRO2_THEME_HERO_ICON_FILES = {
  securityKeys: 'hero_icon_security_keys.bin',
  receive: 'hero_icon_receive.bin',
  connectWallet: 'hero_icon_connect_wallet.bin',
  scan: 'hero_icon_scan.bin',
  nftGallery: 'hero_icon_nft_gallery_1.bin',
  settings: 'hero_icon_settings.bin',
  backUp: 'hero_icon_back_up.bin',
  findMy: 'hero_icon_find_my.bin',
  tips: 'hero_icon_tips.bin',
} as const;

export type Pro2ThemeHeroIconKey = keyof typeof PRO2_THEME_HERO_ICON_FILES;

export type Pro2ThemeColorInput = number | string;

export type Pro2ThemePortfolioColors = [
  Pro2ThemeColorInput,
  Pro2ThemeColorInput,
  Pro2ThemeColorInput,
  Pro2ThemeColorInput,
  Pro2ThemeColorInput
];

export type Pro2ThemeManifest = {
  v: 1;
  id?: string;
  portfolioColors?: [number, number, number, number, number];
  portfolioOtherColor?: number;
  portfolioGradient?: boolean;
};

export type Pro2ThemeManifestInput = {
  id?: string;
  portfolioColors?: Pro2ThemePortfolioColors;
  portfolioOtherColor?: Pro2ThemeColorInput;
  portfolioGradient?: boolean;
};

export type Pro2ThemeHeroIconsEncodedInput = Partial<Record<Pro2ThemeHeroIconKey, Uint8Array>>;

export type Pro2ThemePackageFromEncodedIconsInput = Pro2ThemeManifestInput & {
  heroIcons?: Pro2ThemeHeroIconsEncodedInput;
};

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const LVGL_IMAGE_HEADER_MAGIC = 0x19;
const LVGL_COLOR_FORMAT_RGB565 = 0x12;

function invalidParameter(message: string): Error {
  return ERRORS.TypedError(HardwareErrorCode.CallMethodInvalidParameter, message);
}

export function parsePro2ThemeColor(value: unknown, parameterName: string): number {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > PRO2_THEME_RGB888_MAX) {
      throw invalidParameter(
        `Parameter [${parameterName}] must be an integer RGB888 color between 0 and 0xFFFFFF or #RRGGBB.`
      );
    }
    return value;
  }

  if (typeof value === 'string' && HEX_COLOR_PATTERN.test(value)) {
    return Number.parseInt(value.slice(1), 16);
  }

  throw invalidParameter(
    `Parameter [${parameterName}] must be an integer RGB888 color between 0 and 0xFFFFFF or #RRGGBB.`
  );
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
  // eslint-disable-next-line no-bitwise
  const colorFormat = data[1] & 0x1f;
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
    stride !== PRO2_THEME_HERO_ICON_STRIDE
  ) {
    throw invalidParameter(
      `Parameter [heroIcons.${key}] must be a valid ${PRO2_THEME_HERO_ICON_WIDTH}x${PRO2_THEME_HERO_ICON_HEIGHT} LVGL RGB565 image.`
    );
  }

  return data;
}

export function buildPro2ThemeManifest(input: Pro2ThemeManifestInput): {
  manifest: Pro2ThemeManifest;
  bytes?: Uint8Array;
  hasPortfolioOverride: boolean;
  hasManifestData: boolean;
} {
  const { id, portfolioColors, portfolioOtherColor, portfolioGradient } = input;
  const manifest: Pro2ThemeManifest = { v: PRO2_THEME_SCHEMA_VERSION };
  let hasPortfolioOverride = false;
  let hasManifestData = false;

  if (id !== undefined) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw invalidParameter('Parameter [id] must be a non-empty string when provided.');
    }
    manifest.id = id;
    hasManifestData = true;
  }

  if (portfolioColors !== undefined) {
    if (
      !Array.isArray(portfolioColors) ||
      portfolioColors.length !== PRO2_THEME_PORTFOLIO_COLOR_COUNT
    ) {
      throw invalidParameter(
        `Parameter [portfolioColors] must contain exactly ${PRO2_THEME_PORTFOLIO_COLOR_COUNT} colors.`
      );
    }
    manifest.portfolioColors = [
      parsePro2ThemeColor(portfolioColors[0], 'portfolioColors[0]'),
      parsePro2ThemeColor(portfolioColors[1], 'portfolioColors[1]'),
      parsePro2ThemeColor(portfolioColors[2], 'portfolioColors[2]'),
      parsePro2ThemeColor(portfolioColors[3], 'portfolioColors[3]'),
      parsePro2ThemeColor(portfolioColors[4], 'portfolioColors[4]'),
    ];
    hasPortfolioOverride = true;
    hasManifestData = true;
  }

  if (portfolioOtherColor !== undefined) {
    manifest.portfolioOtherColor = parsePro2ThemeColor(portfolioOtherColor, 'portfolioOtherColor');
    hasPortfolioOverride = true;
    hasManifestData = true;
  }

  if (portfolioGradient !== undefined) {
    if (typeof portfolioGradient !== 'boolean') {
      throw invalidParameter('Parameter [portfolioGradient] must be a boolean.');
    }
    manifest.portfolioGradient = portfolioGradient;
    hasPortfolioOverride = true;
    hasManifestData = true;
  }

  if (!hasManifestData) {
    return { manifest, hasPortfolioOverride, hasManifestData };
  }

  const json = JSON.stringify(manifest);
  const bytes = encodeUtf8(json);
  if (bytes.byteLength > PRO2_THEME_MANIFEST_MAX_SIZE) {
    throw invalidParameter(
      `Serialized theme.json (${bytes.byteLength} bytes) exceeds the firmware ${PRO2_THEME_MANIFEST_MAX_SIZE}-byte limit.`
    );
  }

  return {
    manifest,
    bytes,
    hasPortfolioOverride,
    hasManifestData,
  };
}

function tryParsePro2ThemeColor(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= PRO2_THEME_RGB888_MAX
      ? value
      : undefined;
  }
  if (typeof value === 'string' && HEX_COLOR_PATTERN.test(value)) {
    return Number.parseInt(value.slice(1), 16);
  }
  return undefined;
}

export function parsePro2ThemeManifest(input: Uint8Array | string): Pro2ThemeManifest | null {
  const rawText = typeof input === 'string' ? input : decodeUtf8(input);
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.v !== PRO2_THEME_SCHEMA_VERSION) {
    return null;
  }

  const manifest: Pro2ThemeManifest = { v: PRO2_THEME_SCHEMA_VERSION };

  if (candidate.id !== undefined) {
    if (typeof candidate.id === 'string' && candidate.id.trim().length > 0) {
      manifest.id = candidate.id.trim();
    } else if (typeof candidate.id !== 'string') {
      return null;
    }
  }

  if (candidate.portfolioColors !== undefined) {
    if (
      !Array.isArray(candidate.portfolioColors) ||
      candidate.portfolioColors.length !== PRO2_THEME_PORTFOLIO_COLOR_COUNT
    ) {
      return null;
    }
    const colors: number[] = [];
    for (const item of candidate.portfolioColors) {
      const parsedColor = tryParsePro2ThemeColor(item);
      if (parsedColor === undefined) {
        return null;
      }
      colors.push(parsedColor);
    }
    manifest.portfolioColors = colors as [number, number, number, number, number];
  }

  if (candidate.portfolioOtherColor !== undefined) {
    const parsedOther = tryParsePro2ThemeColor(candidate.portfolioOtherColor);
    if (parsedOther === undefined) {
      return null;
    }
    manifest.portfolioOtherColor = parsedOther;
  }

  if (candidate.portfolioGradient !== undefined) {
    if (typeof candidate.portfolioGradient !== 'boolean') {
      return null;
    }
    manifest.portfolioGradient = candidate.portfolioGradient;
  }

  return manifest;
}

export function buildPro2ThemePackageFromEncodedIcons(
  input: Pro2ThemePackageFromEncodedIconsInput
): {
  packageData: Uint8Array;
  entries: string[];
  manifest?: Pro2ThemeManifest;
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

  const manifestResult = buildPro2ThemeManifest(input);
  const packageEntries: Pro2HostAssetPackageEntry[] = [];

  if (manifestResult.hasManifestData && manifestResult.bytes) {
    packageEntries.push({
      name: PRO2_THEME_MANIFEST_NAME,
      data: manifestResult.bytes,
    });
  }

  let hasAnyHeroIcon = false;
  if (input.heroIcons) {
    const keys = Object.keys(PRO2_THEME_HERO_ICON_FILES) as Pro2ThemeHeroIconKey[];
    for (const key of keys) {
      const iconData = input.heroIcons[key];
      if (iconData !== undefined) {
        hasAnyHeroIcon = true;
        packageEntries.push({
          name: PRO2_THEME_HERO_ICON_FILES[key],
          data: assertValidPro2ThemeHeroIconBinary(iconData, key),
        });
      }
    }
  }

  if (!hasAnyHeroIcon && !manifestResult.hasPortfolioOverride) {
    throw invalidParameter(
      'Theme package must include at least one hero icon or portfolio style override.'
    );
  }

  const packageData = buildPro2HostAssetPackage(packageEntries);
  return {
    packageData,
    entries: packageEntries.map(entry => entry.name),
    ...(manifestResult.hasManifestData ? { manifest: manifestResult.manifest } : {}),
  };
}
