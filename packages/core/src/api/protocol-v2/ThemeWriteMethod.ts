import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';

import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import { ProtocolV2UiInteractionCoordinator } from '../../protocols/protocol-v2/uiInteraction';
import { LoggerNames, getLogger } from '../../utils';
import { isPro2ThemeGuid } from '../../utils/pro2Theme';
import { BaseMethod } from '../BaseMethod';
import {
  getRemainingProtocolV2TimeoutMs,
  runWithProtocolV2Deadline,
} from '../helpers/protocolV2TimeoutBudget';

const DEVICE_SETTINGS_GET_MESSAGE_TYPE = 60411;
const DEVICE_SETTINGS_SET_MESSAGE_TYPE = 60412;
const FILESYSTEM_FILE_WRITE_MESSAGE_TYPE = 60805;
const Log = getLogger(LoggerNames.Method);

export abstract class ThemeWriteMethod<T> extends BaseMethod<T> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  protected async assertCapabilities(deadlineAt?: number) {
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
    return protocolInfo;
  }

  protected async readThemeGuid(deadlineAt?: number) {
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
    return settings.theme_guid;
  }

  protected async confirmTheme(guid: string, deadlineAt?: number) {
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
      themeGuid: settingsRefreshed ? this.device.state?.settings.themeGuid ?? null : null,
      message: response.message?.message,
    };
  }
}
