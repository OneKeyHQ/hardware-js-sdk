import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import { LoggerNames, getLogger } from '../../utils';
import { BaseMethod } from '../BaseMethod';
import { invalidParameter } from '../helpers/filesystemValidation';

export type DeviceResetThemeParams = {
  timeoutMs?: number;
};

export type DeviceResetThemeResponse = {
  themePath: string | null;
  message?: string;
};

const DEVICE_SETTINGS_SET_MESSAGE_TYPE = 60412;
const Log = getLogger(LoggerNames.Method);

export default class DeviceResetTheme extends BaseMethod<DeviceResetThemeParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    const { timeoutMs } = (this.payload ?? {}) as DeviceResetThemeParams;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw invalidParameter('Parameter [timeoutMs] must be a positive integer.');
    }

    this.params = { timeoutMs };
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
    const protocolInfo = await this.device.ensureProtocolV2RuntimeContext();
    if (!supportsProtocolV2Message(protocolInfo, DEVICE_SETTINGS_SET_MESSAGE_TYPE)) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }

    this.throwIfAborted();
    const response = await this.device.commands.typedCall(
      'DeviceSettingsSet',
      'Success',
      {
        settings: { theme_path: '' },
      },
      this.params.timeoutMs !== undefined ? { timeoutMs: this.params.timeoutMs } : undefined
    );

    let settingsRefreshed = false;
    try {
      await this.device.refreshProtocolV2SettingsAfterMutation();
      settingsRefreshed = true;
    } catch (error) {
      // The theme is already reset on device. A transient read-back failure
      // must not make callers replay an already-confirmed settings change.
      Log.warn('Protocol V2 theme settings refresh failed after reset', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      themePath: settingsRefreshed ? this.device.state?.settings.themePath ?? null : null,
      message: response.message?.message,
    };
  }
}
