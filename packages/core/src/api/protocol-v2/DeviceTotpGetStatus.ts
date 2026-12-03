import { BaseMethod } from '../BaseMethod';
import {
  TOTP_MAX_ACCOUNTS_DEFAULT,
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { DeviceTotpGetStatusParams, DeviceTotpStatusResult } from './totpHelpers';

export default class DeviceTotpGetStatus extends BaseMethod<DeviceTotpGetStatusParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2UiMode = 'none';
    this.params = {
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_SILENT_SYNC_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpStatusResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTotpStatusGet,
    ]);

    const { message } = await this.device.commands.typedCall(
      'DeviceTotpStatusGet',
      'DeviceTotpStatus',
      {},
      { timeoutMs: this.params.timeoutMs }
    );

    const maxCount =
      typeof message.max_count === 'number' && message.max_count > 0
        ? message.max_count
        : TOTP_MAX_ACCOUNTS_DEFAULT;
    const usedCount = Math.max(0, message.used_count ?? 0);
    const remainingCount = Math.max(0, maxCount - usedCount);

    return {
      usedCount,
      maxCount,
      remainingCount,
      isFull: remainingCount === 0,
      timeSynced: message.time_synced,
      deviceTimestamp: message.device_timestamp,
      lastImportRequestId: message.last_import_request_id,
      requiresMainPin: message.requires_main_pin,
    };
  }
}
