import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST } from '../../constants/ui-request';
import { createUiMessage } from '../../events';
import { BaseMethod } from '../BaseMethod';
import {
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureMainPinUnlockedForTotp,
  ensureProtocolV2TotpMessagesSupported,
  formatTotpMetadataItem,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { KnownDevice } from '../../types';
import type {
  DeviceTotpExportAuthorizeParams,
  DeviceTotpExportAuthorizeResult,
} from './totpHelpers';

export default class DeviceTotpExportAuthorize extends BaseMethod<DeviceTotpExportAuthorizeParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'unlock-before-run';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2PreUnlockPinType = DeviceSessionPinType.Main;
    this.protocolV2UiInteraction = {
      request: 'button',
      source: 'method-lifecycle',
      reason: 'device-management',
      completion: 'operation-completed',
      deviceOnly: true,
      operation: this.name,
    };
    this.params = {
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_DEFAULT_CONFIRM_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpExportAuthorizeResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTotpExportAuthorize,
      TOTP_WIRE_IDS.DeviceTotpExportSecrets,
    ]);

    // Enforce main PIN before firmware opens the Allow Export confirmation prompt.
    const didUpgradePin = await ensureMainPinUnlockedForTotp(this.device, this.name);
    if (didUpgradePin && this.postMessage && this.protocolV2UiInteraction) {
      const { request: _req, ...metadata } = this.protocolV2UiInteraction;
      this.postMessage(
        createUiMessage(UI_REQUEST.REQUEST_BUTTON, {
          device: this.device.toMessageObject() as KnownDevice,
          ...metadata,
        })
      );
    }

    const { message } = await this.device.commands.typedCall(
      'DeviceTotpExportAuthorize',
      'DeviceTotpExportMetadata',
      { require_main_pin: true },
      { timeoutMs: this.params.timeoutMs }
    );

    const expiresInMs = Math.max(0, message.expires_in_ms ?? 0);
    return {
      sessionId: message.session_id,
      expiresInMs,
      expiresAt: Date.now() + expiresInMs,
      accounts: (message.accounts ?? []).map(formatTotpMetadataItem),
    };
  }
}
