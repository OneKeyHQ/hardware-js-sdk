import { ERRORS, HardwareErrorCode, createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import {
  ProtocolV2UiInteractionCoordinator,
  isProtocolV2UiEnabled,
} from '../../protocols/protocol-v2/uiInteraction';
import {
  PRO2_THEME_DIRECTORY,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_MANIFEST_NAME,
  PRO2_THEME_MANIFEST_PATH,
  type Pro2ThemeManifest,
  parsePro2ThemeManifest,
} from '../../utils/pro2Theme';
import { BaseMethod } from '../BaseMethod';
import {
  invalidParameter,
  validateProtocolV2FilesystemPath,
} from '../helpers/filesystemValidation';
import { readProtocolV2File } from '../helpers/protocolV2FileRead';
import {
  createProtocolV2Deadline,
  getRemainingProtocolV2TimeoutMs,
  runWithProtocolV2Deadline,
} from '../helpers/protocolV2TimeoutBudget';

export type DeviceGetThemeParams = {
  /**
   * Prompt to unlock a locked device when a custom theme is active and reading
   * `vol1:/theme/theme.json` requires filesystem access. Defaults to `false`.
   */
  unlockOnLocked?: boolean;
  timeoutMs?: number;
  /** Optional epoch deadline (ms) shared across status read, unlock, and manifest readback. */
  deadlineAt?: number;
};

export type DeviceGetThemeResponse = {
  active: boolean;
  themePath: string | null;
  themeId: string | null;
  manifest: Pro2ThemeManifest | null;
  manifestPresent: boolean;
  unlocked: boolean;
};

const DEVICE_SETTINGS_GET_MESSAGE_TYPE = 60411;
const FILESYSTEM_PATH_INFO_QUERY_MESSAGE_TYPE = 60802;
const FILESYSTEM_FILE_READ_MESSAGE_TYPE = 60804;

function hasThemeManifestPath(themePath: string): boolean {
  return themePath.trim().toLowerCase().endsWith('.json');
}

function resolveThemeManifestPath(themePath: string): string {
  const trimmed = themePath.trim();
  if (!trimmed) {
    return PRO2_THEME_MANIFEST_PATH;
  }
  try {
    const candidate = trimmed.toLowerCase().endsWith('.json')
      ? trimmed
      : `${trimmed.replace(/\/+$/, '')}/${PRO2_THEME_MANIFEST_NAME}`;
    const validated = validateProtocolV2FilesystemPath(candidate, 'themePath');
    if (
      validated === PRO2_THEME_MANIFEST_PATH ||
      validated.startsWith(`${PRO2_THEME_DIRECTORY}/`)
    ) {
      return validated;
    }
  } catch {
    // Fall back to the canonical vol1:/theme/theme.json path for non-standard values.
  }
  return PRO2_THEME_MANIFEST_PATH;
}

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
    // theme is active, and silent callers can inspect themePath even while locked.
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

    const rawThemePath = state.settings.themePath;
    const themePath =
      typeof rawThemePath === 'string' && rawThemePath.length > 0 ? rawThemePath : null;
    let unlocked = state.status.unlocked === true;

    if (!themePath) {
      return {
        active: false,
        themePath: null,
        themeId: null,
        manifest: null,
        manifestPresent: false,
        unlocked,
      };
    }

    // Icon-only themes report the theme directory (`vol1:/theme`) without a
    // `theme.json` manifest, so there is nothing on disk that requires unlocking.
    if (!hasThemeManifestPath(themePath)) {
      return {
        active: true,
        themePath,
        themeId: null,
        manifest: null,
        manifestPresent: false,
        unlocked,
      };
    }

    const hasPathInfo = supportsProtocolV2Message(
      protocolInfo,
      FILESYSTEM_PATH_INFO_QUERY_MESSAGE_TYPE
    );
    const hasFileRead = supportsProtocolV2Message(protocolInfo, FILESYSTEM_FILE_READ_MESSAGE_TYPE);
    if (!hasPathInfo || !hasFileRead) {
      return {
        active: true,
        themePath,
        themeId: null,
        manifest: null,
        manifestPresent: false,
        unlocked,
      };
    }

    if (!unlocked) {
      if (!this.params.unlockOnLocked) {
        return {
          active: true,
          themePath,
          themeId: null,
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
    const manifestPath = resolveThemeManifestPath(themePath);
    const file = await readProtocolV2File({
      commands: this.device.commands,
      path: manifestPath,
      maxTotalSize: PRO2_THEME_MANIFEST_MAX_SIZE,
      allowMissing: true,
      deadlineAt,
      throwIfAborted: () => this.throwIfAborted(),
    });
    if (!file) {
      return {
        active: true,
        themePath,
        themeId: null,
        manifest: null,
        manifestPresent: false,
        unlocked,
      };
    }

    const manifest = parsePro2ThemeManifest(file.data);
    return {
      active: true,
      themePath,
      themeId: manifest?.id ?? null,
      manifest,
      manifestPresent: true,
      unlocked,
    };
  }
}
