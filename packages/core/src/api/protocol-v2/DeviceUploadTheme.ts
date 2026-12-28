import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST, createUiMessage } from '../../events/ui-request';
import {
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_HEIGHT,
  PRO2_THEME_HERO_ICON_WIDTH,
  type Pro2ThemeHeroIconKey,
  type Pro2ThemeHeroIconsEncodedInput,
  type Pro2ThemeManifest,
  type Pro2ThemeManifestInput,
  buildPro2ThemePackageFromEncodedIcons,
  encodePro2ThemeHeroIcon,
  getPro2ThemePackagePath,
} from '../../utils/pro2Theme';
import { ThemeWriteMethod } from './ThemeWriteMethod';
import { decodeJpegBase64ToRgba } from '../helpers/base64Data';
import { invalidParameter } from '../helpers/filesystemValidation';
import {
  createProtocolV2AssetFileWriteRecovery,
  writeProtocolV2File,
} from '../helpers/protocolV2FileWrite';
import { createProtocolV2Deadline } from '../helpers/protocolV2TimeoutBudget';

export type DeviceUploadThemeHeroIcons = Partial<Record<Pro2ThemeHeroIconKey, string>>;

export type DeviceUploadThemeParams = Pro2ThemeManifestInput & {
  /** 255x255 hero card icon JPEG payloads encoded as Base64 without data URL prefixes. */
  heroIcons?: DeviceUploadThemeHeroIcons;
  chunkSize?: number;
  timeoutMs?: number;
  /** Optional epoch deadline (ms) shared across pre-unlock, transfer, confirmation, and readback. */
  deadlineAt?: number;
};

export type DeviceUploadThemeResponse = {
  path: string;
  themeGuid: string | null;
  size: number;
  entries: string[];
  manifest: Pro2ThemeManifest;
  message?: string;
};

export default class DeviceUploadTheme extends ThemeWriteMethod<DeviceUploadThemeParams> {
  private builtTheme?: {
    packageData: Uint8Array;
    entries: string[];
    manifest: Pro2ThemeManifest;
  };

  init() {
    const { guid, name, version, portfolioGradient, heroIcons, chunkSize, timeoutMs, deadlineAt } =
      this.payload;

    if (chunkSize !== undefined && (!Number.isInteger(chunkSize) || chunkSize <= 0)) {
      throw invalidParameter('Parameter [chunkSize] must be a positive integer.');
    }
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw invalidParameter('Parameter [timeoutMs] must be a positive integer.');
    }
    if (deadlineAt !== undefined && (!Number.isInteger(deadlineAt) || deadlineAt <= 0)) {
      throw invalidParameter('Parameter [deadlineAt] must be a positive integer.');
    }

    let encodedIcons: Pro2ThemeHeroIconsEncodedInput | undefined;
    if (heroIcons !== undefined) {
      if (typeof heroIcons !== 'object' || heroIcons === null || Array.isArray(heroIcons)) {
        throw invalidParameter('Parameter [heroIcons] must be an object.');
      }
      for (const key of Object.keys(heroIcons)) {
        if (!Object.prototype.hasOwnProperty.call(PRO2_THEME_HERO_ICON_FILES, key)) {
          throw invalidParameter(
            `Parameter [heroIcons.${key}] is not a supported theme hero icon.`
          );
        }
      }

      encodedIcons = {};
      for (const key of Object.keys(PRO2_THEME_HERO_ICON_FILES) as Pro2ThemeHeroIconKey[]) {
        const jpegBase64 = heroIcons[key];
        if (jpegBase64 !== undefined) {
          const decoded = decodeJpegBase64ToRgba({
            jpegBase64,
            parameterName: `heroIcons.${key}`,
            expectedWidth: PRO2_THEME_HERO_ICON_WIDTH,
            expectedHeight: PRO2_THEME_HERO_ICON_HEIGHT,
          });
          encodedIcons[key] = encodePro2ThemeHeroIcon(decoded.data);
        }
      }
    }

    this.builtTheme = buildPro2ThemePackageFromEncodedIcons({
      guid,
      name,
      version,
      portfolioGradient,
      heroIcons: encodedIcons,
    });
    this.params = {
      guid,
      name,
      version,
      portfolioGradient,
      heroIcons,
      chunkSize,
      timeoutMs,
      deadlineAt,
    };
    this.protocolV2DeadlineAt = deadlineAt ?? createProtocolV2Deadline(timeoutMs);
    this.unlockPolicy = 'unlock-before-run';
    // Theme uploads write to storage and apply settings via DeviceSettingsSet; either PIN
    // may authorize this device-management action.
    this.protocolV2PreUnlockPinType = DeviceSessionPinType.Any;
    this.skipForceUpdateCheck = true;
    this.useDevicePassphraseState = false;
  }

  async run(): Promise<DeviceUploadThemeResponse> {
    const { builtTheme } = this;
    if (!builtTheme) {
      throw invalidParameter('Theme package data has not been initialized.');
    }

    const deadlineAt = this.protocolV2DeadlineAt ?? createProtocolV2Deadline(this.params.timeoutMs);
    await this.assertCapabilities(deadlineAt);
    this.throwIfAborted();

    const { guid } = builtTheme.manifest;
    const currentGuid = await this.readThemeGuid(deadlineAt);
    if (currentGuid === guid) {
      throw invalidParameter('Cannot overwrite the active theme. Use a new GUID.');
    }
    const path = getPro2ThemePackagePath(guid);
    await writeProtocolV2File({
      commands: this.device.commands,
      path,
      data: builtTheme.packageData,
      totalSize: builtTheme.packageData.byteLength,
      chunkSize: this.params.chunkSize,
      timeoutMs: this.params.timeoutMs,
      deadlineAt,
      maxChunkRetries: 3,
      recoverConnection: createProtocolV2AssetFileWriteRecovery(this),
      overwrite: true,
      append: false,
      throwIfAborted: () => this.throwIfAborted(),
      onProgress: progress => {
        if (typeof this.postMessage !== 'function') return;
        this.postMessage(
          createUiMessage(UI_REQUEST.DEVICE_PROGRESS, {
            ...progress,
            transferredBytes: progress.transferredBytes,
            totalBytes: builtTheme.packageData.byteLength,
          })
        );
      },
    });

    const result = await this.confirmTheme(guid, deadlineAt);
    return {
      path,
      ...result,
      size: builtTheme.packageData.byteLength,
      entries: builtTheme.entries,
      manifest: builtTheme.manifest,
    };
  }
}
