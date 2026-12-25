import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { BaseMethod } from '../BaseMethod';
import {
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeTimeoutMs,
  normalizeTotpMaxCount,
} from './totpHelpers';

import type { DeviceTotpGetStatusParams, DeviceTotpStatusResult } from './totpHelpers';

export default class DeviceTotpGetStatus extends BaseMethod<DeviceTotpGetStatusParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    // Real firmware-pro2 host_firewall requires HOST_CAPABILITY_TOTP (STATES_UNLOCKED).
    this.unlockPolicy = 'unlock-before-run';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2PreUnlockPinType = DeviceSessionPinType.Main;
    this.protocolV2UiMode = 'auto';
    this.params = {
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_SILENT_SYNC_TIMEOUT_MS),
    };
  }

  async protocolV2PreflightBeforeUnlock(): Promise<void> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.TotpCountGet,
    ]);
  }

  async run(): Promise<DeviceTotpStatusResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.TotpCountGet,
    ]);

    const { message } = await this.device.commands.typedCall(
      'TotpCountGet',
      'TotpCount',
      {},
      { timeoutMs: this.params.timeoutMs, signal: this.abortSignal }
    );

    const maxCount = normalizeTotpMaxCount(message.capacity);
    const usedCount = Math.max(0, message.total ?? 0);
    const remainingCount = Math.max(0, maxCount - usedCount);

    return {
      usedCount,
      maxCount,
      remainingCount,
      isFull: remainingCount === 0,
    };
  }
}
