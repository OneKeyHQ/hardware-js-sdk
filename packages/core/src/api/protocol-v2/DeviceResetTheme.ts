import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import { LoggerNames, getLogger } from '../../utils';
import { BaseMethod } from '../BaseMethod';
import { invalidParameter } from '../helpers/filesystemValidation';
import {
  createProtocolV2Deadline,
  getRemainingProtocolV2TimeoutMs,
  runWithProtocolV2Deadline,
} from '../helpers/protocolV2TimeoutBudget';

export type DeviceResetThemeParams = {
  timeoutMs?: number;
  /** Optional epoch deadline (ms) shared across pre-unlock, confirmation, and readback. */
  deadlineAt?: number;
};

export type DeviceResetThemeResponse = {
  themeGuid: string | null;
  message?: string;
};

const DEVICE_SETTINGS_SET_MESSAGE_TYPE = 60412;
const Log = getLogger(LoggerNames.Method);

export default class DeviceResetTheme extends BaseMethod<DeviceResetThemeParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    const { timeoutMs, deadlineAt } = (this.payload ?? {}) as DeviceResetThemeParams;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw invalidParameter('Parameter [timeoutMs] must be a positive integer.');
    }
    if (deadlineAt !== undefined && (!Number.isInteger(deadlineAt) || deadlineAt <= 0)) {
      throw invalidParameter('Parameter [deadlineAt] must be a positive integer.');
    }

    this.params = { timeoutMs, deadlineAt };
    this.protocolV2DeadlineAt = deadlineAt ?? createProtocolV2Deadline(timeoutMs);
    this.unlockPolicy = 'unlock-before-run';
    // Theme reset modifies protected settings via DeviceSettingsSet; either PIN
    // may authorize this device-management action.
    this.protocolV2PreUnlockPinType = DeviceSessionPinType.Any;
    this.skipForceUpdateCheck = true;
    this.useDevicePassphraseState = false;
    this.protocolV2UiInteraction = {
      request: 'button',
      source: 'method-lifecycle',
      reason: 'device-management',
      completion: 'operation-completed',
      deviceOnly: true,
      operation: this.name,
    };
  }

  async run(): Promise<DeviceResetThemeResponse> {
    const deadlineAt = this.protocolV2DeadlineAt ?? createProtocolV2Deadline(this.params.timeoutMs);
    const contextTimeoutMs =
      deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
    const protocolInfo = await this.device.ensureProtocolV2RuntimeContext(contextTimeoutMs);
    if (!supportsProtocolV2Message(protocolInfo, DEVICE_SETTINGS_SET_MESSAGE_TYPE)) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }

    this.throwIfAborted();
    const confirmTimeoutMs =
      deadlineAt !== undefined ? getRemainingProtocolV2TimeoutMs(deadlineAt) : undefined;
    const response = await this.device.commands.typedCall(
      'DeviceSettingsSet',
      'Success',
      {
        settings: { theme_guid: '' },
      },
      confirmTimeoutMs !== undefined ? { timeoutMs: confirmTimeoutMs } : undefined
    );

    // Clear any cached themeGuid immediately after confirmed reset so a read-back
    // timeout or omitted optional theme_guid cannot retain the removed theme.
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
      // The theme is already reset on device. A transient read-back failure
      // must not make callers replay an already-confirmed settings change.
      Log.warn('Protocol V2 theme settings refresh failed after reset', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      themeGuid: settingsRefreshed ? this.device.state?.settings.themeGuid ?? null : null,
      message: response.message?.message,
    };
  }
}
