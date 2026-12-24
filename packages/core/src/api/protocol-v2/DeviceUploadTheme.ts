import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST, createUiMessage } from '../../events/ui-request';
import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import { ProtocolV2UiInteractionCoordinator } from '../../protocols/protocol-v2/uiInteraction';
import { LoggerNames, getLogger } from '../../utils';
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
  isPro2ThemeGuid,
} from '../../utils/pro2Theme';
import { BaseMethod } from '../BaseMethod';
import { decodeJpegBase64ToRgba } from '../helpers/base64Data';
import { invalidParameter } from '../helpers/filesystemValidation';
import {
  createProtocolV2AssetFileWriteRecovery,
  writeProtocolV2File,
} from '../helpers/protocolV2FileWrite';
import {
  createProtocolV2Deadline,
  getRemainingProtocolV2TimeoutMs,
  runWithProtocolV2Deadline,
} from '../helpers/protocolV2TimeoutBudget';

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

const DEVICE_SETTINGS_GET_MESSAGE_TYPE = 60411;
const DEVICE_SETTINGS_SET_MESSAGE_TYPE = 60412;
const FILESYSTEM_FILE_WRITE_MESSAGE_TYPE = 60805;
const Log = getLogger(LoggerNames.Method);

export default class DeviceUploadTheme extends BaseMethod<DeviceUploadThemeParams> {
  private builtTheme?: {
    packageData: Uint8Array;
    entries: string[];
    manifest: Pro2ThemeManifest;
  };

  getSupportedProtocols() {
    return ['V2'] as const;
  }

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

  private async assertCapabilities(deadlineAt?: number) {
    const contextTimeoutMs =
      deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
    const protocolInfo = await this.device.ensureProtocolV2RuntimeContext(contextTimeoutMs);
    const hasFileWrite = supportsProtocolV2Message(
      protocolInfo,
      FILESYSTEM_FILE_WRITE_MESSAGE_TYPE
    );
    const hasSettingsGet = supportsProtocolV2Message(
      protocolInfo,
      DEVICE_SETTINGS_GET_MESSAGE_TYPE
    );
    const hasSettingsSet = supportsProtocolV2Message(
      protocolInfo,
      DEVICE_SETTINGS_SET_MESSAGE_TYPE
    );
    if (!hasFileWrite || !hasSettingsGet || !hasSettingsSet) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }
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
    // A failed post-apply readback can leave the cache empty. Only an explicit
    // empty GUID from the device means that the built-in theme is active.
    const { message: settings } = await runWithProtocolV2Deadline(
      () =>
        this.device.commands.typedCall(
          'DeviceSettingsGet',
          'DeviceSettings',
          {},
          deadlineAt !== undefined
            ? { timeoutMs: getRemainingProtocolV2TimeoutMs(deadlineAt) }
            : undefined
        ),
      deadlineAt
    );
    this.throwIfAborted();
    if (settings.theme_guid !== '' && !isPro2ThemeGuid(settings.theme_guid)) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }
    if (settings.theme_guid === guid) {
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

    this.throwIfAborted();
    // Firmware presents an on-device confirmation prompt for theme_guid changes.
    new ProtocolV2UiInteractionCoordinator(this.device, this.postMessage).enterMethodInteraction({
      request: 'button',
      source: 'method-lifecycle',
      reason: 'device-management',
      completion: 'operation-completed',
      deviceOnly: true,
      operation: this.name,
    });

    const confirmTimeoutMs =
      deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
    const response = await this.device.commands.typedCall(
      'DeviceSettingsSet',
      'Success',
      {
        settings: { theme_guid: guid },
      },
      confirmTimeoutMs !== undefined ? { timeoutMs: confirmTimeoutMs } : undefined
    );

    // Invalidate any previously cached themeGuid immediately after confirmed write so a
    // failed or partial DeviceSettingsGet cannot keep reporting stale theme metadata.
    this.device.updateState?.({ settings: { themeGuid: null } }, 'settings-write');

    let settingsRefreshed = false;
    try {
      await runWithProtocolV2Deadline(
        () =>
          this.device.refreshProtocolV2SettingsAfterMutation(
            deadlineAt !== undefined ? { deadlineAt } : undefined
          ),
        deadlineAt
      );
      settingsRefreshed = true;
    } catch (error) {
      // The theme is already applied. A transient read-back failure must not
      // make callers retry the completed file upload.
      Log.warn('Protocol V2 theme settings refresh failed after apply', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      path,
      themeGuid: settingsRefreshed ? this.device.state?.settings.themeGuid ?? null : null,
      size: builtTheme.packageData.byteLength,
      entries: builtTheme.entries,
      manifest: builtTheme.manifest,
      message: response.message?.message,
    };
  }
}
