import { BaseMethod } from '../BaseMethod';
import {
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { DeviceTimeGetParams, DeviceTimeGetResult } from './totpHelpers';

export default class DeviceTimeGet extends BaseMethod<DeviceTimeGetParams> {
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

  async run(): Promise<DeviceTimeGetResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTimeGet,
    ]);

    // Real firmware-pro2 (origin/feat/utc_sync) replies with DeviceTime (60472).
    const { message } = await this.device.commands.typedCall(
      'DeviceTimeGet',
      'DeviceTime',
      {},
      { timeoutMs: this.params.timeoutMs }
    );

    const unixSecond = Number(message.unix_second ?? 0);
    const lastSyncSecond = Number(message.last_sync_second ?? 0);

    return {
      unixSecond,
      lastSyncSecond,
      hasSynced: lastSyncSecond > 0,
    };
  }
}
