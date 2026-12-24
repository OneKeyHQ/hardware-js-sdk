export { getLogger, enableLog, LoggerNames, getLog, setLoggerPostMessage } from './logger';
export * from './assets';
export * from './versionUtils';
export * from './patch';
export * from './tracing';
// Device utils
export {
  getDeviceTypeByBleName,
  getDeviceType,
  getDeviceBleName,
  getDeviceSerialNo,
  getDeviceUUID,
  getDeviceLabel,
  getMethodVersionRange,
  getFirmwareType,
} from './deviceInfoUtils';
export {
  getDeviceBoardloaderVersion,
  getDeviceBootloaderVersion,
  getDeviceFirmwareVersion,
  getDeviceBLEFirmwareVersion,
} from './deviceVersionUtils';
export {
  getFirmwareUpdateField,
  supportInputPinOnSoftware,
  getFirmwareUpdateFieldArray,
} from './deviceFeaturesUtils';
export {
  checkNeedUpdateBootForTouch,
  checkNeedUpdateBootForClassicAndMini,
} from '../api/firmware/updateBootloader';
export {
  DEVICE_SETTINGS_NEVER_TIMEOUT_MS,
  DEVICE_SETTINGS_SHARED_FIELDS,
  DEVICE_SETTINGS_V1_ONLY_FIELDS,
  DEVICE_SETTINGS_V2_ONLY_FIELDS,
  PROTOCOL_V2_NEVER_TIMEOUT_MS,
  getAutoLockOptions,
  getAutoShutDownOptions,
  getDeviceSettingsCapabilities,
  getLanguageConfig,
  normalizeSafetyCheckLevel,
} from './deviceSettings';
export type {
  DeviceSettingsCapabilities,
  DeviceSettingsDurationOption,
  DeviceSettingsField,
  DeviceSettingsProtocol,
  DeviceSettingsValueOption,
} from './deviceSettings';

// Helpers utils

export { getHDPath, getScriptType, getOutputScriptType } from '../api/helpers/pathUtils';

export const isBleConnect = (env: string) => env === 'react-native' || env === 'lowlevel';

export {
  getHomeScreenHex,
  getHomeScreenDefaultList,
  getHomeScreenSize,
  getNftSize,
  getThemeIconSize,
} from './homescreen';
export { encodePro2Wallpaper, PRO2_WALLPAPER_HEIGHT, PRO2_WALLPAPER_WIDTH } from './pro2Wallpaper';
export type { Pro2WallpaperColorFormat } from './pro2Wallpaper';
export {
  PRO2_THEME_BLE_CHUNK_SIZE,
  PRO2_THEME_DIRECTORY,
  PRO2_THEME_HERO_ICON_FILE_SIZE,
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_HEIGHT,
  PRO2_THEME_HERO_ICON_RADIUS,
  PRO2_THEME_HERO_ICON_SIZE,
  PRO2_THEME_HERO_ICON_STRIDE,
  PRO2_THEME_HERO_ICON_WIDTH,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_MANIFEST_NAME,
  PRO2_THEME_MANIFEST_PATH,
  PRO2_THEME_PACKAGE_NAME,
  PRO2_THEME_PACKAGE_PATH,
  PRO2_THEME_PORTFOLIO_COLOR_COUNT,
  PRO2_THEME_RGB888_MAX,
  PRO2_THEME_SCHEMA_VERSION,
  buildPro2ThemeManifest,
  buildPro2ThemePackageFromEncodedIcons,
  encodePro2ThemeHeroIcon,
  parsePro2ThemeColor,
  parsePro2ThemeManifest,
} from './pro2Theme';
export type {
  Pro2ThemeColorInput,
  Pro2ThemeHeroIconKey,
  Pro2ThemeHeroIconsEncodedInput,
  Pro2ThemeManifest,
  Pro2ThemeManifestInput,
  Pro2ThemePackageFromEncodedIconsInput,
  Pro2ThemePortfolioColors,
} from './pro2Theme';

export const wait = (ms: number) =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });
