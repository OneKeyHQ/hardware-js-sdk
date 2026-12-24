import { ERRORS, HardwareErrorCode, createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import {
  ProtocolV2UiInteractionCoordinator,
  isProtocolV2UiEnabled,
} from '../../protocols/protocol-v2/uiInteraction';
import { readPro2ThemeManifestEntry } from '../../utils/pro2HostAssetPackage';
import {
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_PACKAGE_MAX_SIZE,
  type Pro2ThemeManifest,
  getPro2ThemePackagePath,
  isPro2ThemeGuid,
  parsePro2ThemeManifest,
} from '../../utils/pro2Theme';
import { BaseMethod } from '../BaseMethod';
import { invalidParameter } from '../helpers/filesystemValidation';
import { readProtocolV2File } from '../helpers/protocolV2FileRead';
import {
  createProtocolV2Deadline,
  getRemainingProtocolV2TimeoutMs,
  runWithProtocolV2Deadline,
} from '../helpers/protocolV2TimeoutBudget';

export type DeviceGetThemeParams = {
  /**
   * Prompt to unlock a locked device when a custom theme is active and reading
   * the packaged manifest requires filesystem access. Defaults to `false`.
   */
  unlockOnLocked?: boolean;
  timeoutMs?: number;
  /** Optional epoch deadline (ms) shared across status read, unlock, and manifest readback. */
  deadlineAt?: number;
};

export type DeviceGetThemeResponse = {
  active: boolean;
  themeGuid: string | null;
  manifest: Pro2ThemeManifest | null;
  manifestPresent: boolean;
  unlocked: boolean;
};

const DEVICE_SETTINGS_GET_MESSAGE_TYPE = 60411;
const FILESYSTEM_PATH_INFO_QUERY_MESSAGE_TYPE = 60802;
const FILESYSTEM_FILE_READ_MESSAGE_TYPE = 60804;

export default class DeviceGetTheme extends BaseMethod<DeviceGetThemeParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    const {
      unlockOnLocked = false,
      timeoutMs,
      deadlineAt,
    } = (this.payload ?? {}) as DeviceGetThemeParams;
    if (typeof unlockOnLocked !== 'boolean') {
      throw invalidParameter('Parameter [unlockOnLocked] must be a boolean.');
    }
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw invalidParameter('Parameter [timeoutMs] must be a positive integer.');
    }
    if (deadlineAt !== undefined && (!Number.isInteger(deadlineAt) || deadlineAt <= 0)) {
      throw invalidParameter('Parameter [deadlineAt] must be a positive integer.');
    }

    this.params = { unlockOnLocked, timeoutMs, deadlineAt };
    this.protocolV2DeadlineAt = deadlineAt ?? createProtocolV2Deadline(timeoutMs);
    // Never auto-unlock upfront: DeviceSettingsGet works without PIN when only default
    // theme is active, and silent callers can inspect themeGuid even while locked.
    this.unlockPolicy = 'none';
    this.skipForceUpdateCheck = true;
    this.useDevicePassphraseState = false;
  }

  async run(): Promise<DeviceGetThemeResponse> {
    const deadlineAt = this.protocolV2DeadlineAt ?? createProtocolV2Deadline(this.params.timeoutMs);
    const contextTimeoutMs =
      deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
    const protocolInfo = await this.device.ensureProtocolV2RuntimeContext(contextTimeoutMs);
    if (!supportsProtocolV2Message(protocolInfo, DEVICE_SETTINGS_GET_MESSAGE_TYPE)) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }

    this.throwIfAborted();
    const state = await runWithProtocolV2Deadline(
      () =>
        this.device.getDeviceState({
          refreshSections: ['status', 'settings'],
          ...(deadlineAt !== undefined ? { deadlineAt } : {}),
        }),
      deadlineAt
    );

    if (state.status.mode === 'bootloader' || state.status.mode === 'romloader') {
      throw ERRORS.TypedError(HardwareErrorCode.NotAllowInBootloaderMode);
    }

    const { themeGuid } = state.settings;
    let unlocked = state.status.unlocked === true;
    if (!isPro2ThemeGuid(themeGuid)) {
      return { active: false, themeGuid: null, manifest: null, manifestPresent: false, unlocked };
    }

    const hasPathInfo = supportsProtocolV2Message(
      protocolInfo,
      FILESYSTEM_PATH_INFO_QUERY_MESSAGE_TYPE
    );
    const hasFileRead = supportsProtocolV2Message(protocolInfo, FILESYSTEM_FILE_READ_MESSAGE_TYPE);
    if (!hasPathInfo || !hasFileRead) {
      return {
        active: true,
        themeGuid,
        manifest: null,
        manifestPresent: false,
        unlocked,
      };
    }

    if (!unlocked) {
      if (!this.params.unlockOnLocked) {
        return {
          active: true,
          themeGuid,
          manifest: null,
          manifestPresent: false,
          unlocked: false,
        };
      }

      const uiCoordinator =
        isProtocolV2UiEnabled(this) && typeof this.postMessage === 'function'
          ? new ProtocolV2UiInteractionCoordinator(this.device, this.postMessage)
          : undefined;
      const unlockInteraction = uiCoordinator?.enterUnlockInteraction(this.name);
      const unlockTimeoutMs =
        deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
      const unlockBudgetOptions =
        deadlineAt !== undefined
          ? {
              timeoutMs: unlockTimeoutMs,
              deadlineAt,
            }
          : {};
      const unlockStatus = await runWithProtocolV2Deadline(
        () =>
          this.device.unlockDevice(
            DeviceSessionPinType.Any,
            uiCoordinator
              ? {
                  emitUiEvent: false,
                  interaction: unlockInteraction,
                  ...unlockBudgetOptions,
                }
              : {
                  source: 'unlock-coordinator',
                  reason: 'device-locked',
                  deviceOnly: true,
                  method: this.name,
                  ...unlockBudgetOptions,
                }
          ),
        deadlineAt
      );
      if (unlockStatus?.unlocked !== true) {
        throw ERRORS.TypedError(
          HardwareErrorCode.RuntimeError,
          'Protocol V2 device remained locked after the unlock flow.'
        );
      }
      unlocked = true;
    }

    this.throwIfAborted();
    const path = getPro2ThemePackagePath(themeGuid);
    const info = await this.device.commands.typedCall(
      'FilesystemPathInfoQuery',
      'FilesystemPathInfo',
      { path },
      deadlineAt !== undefined
        ? { timeoutMs: getRemainingProtocolV2TimeoutMs(deadlineAt) }
        : undefined
    );
    const size = Number(info.message?.size);
    if (
      !info.message?.exist ||
      info.message.directory ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > PRO2_THEME_PACKAGE_MAX_SIZE
    ) {
      return { active: true, themeGuid, manifest: null, manifestPresent: false, unlocked };
    }
    const bytes = await readPro2ThemeManifestEntry(
      async (offset, totalSize) => {
        const file = await readProtocolV2File({
          commands: this.device.commands,
          path,
          offset,
          totalSize,
          deadlineAt,
          throwIfAborted: () => this.throwIfAborted(),
        });
        return file.data;
      },
      size,
      PRO2_THEME_MANIFEST_MAX_SIZE
    );
    const manifest = bytes && parsePro2ThemeManifest(bytes);
    return {
      active: true,
      themeGuid,
      manifest: manifest?.guid === themeGuid ? manifest : null,
      manifestPresent: bytes !== null,
      unlocked,
    };
  }
}
