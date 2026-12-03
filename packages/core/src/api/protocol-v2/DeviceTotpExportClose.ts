import { BaseMethod } from '../BaseMethod';
import {
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeHexString,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { DeviceTotpExportCloseParams, DeviceTotpExportCloseResult } from './totpHelpers';

export default class DeviceTotpExportClose extends BaseMethod<DeviceTotpExportCloseParams> {
  private sessionId = '';

  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2UiMode = 'none';

    this.sessionId = normalizeHexString(this.payload?.sessionId, 'sessionId');
    this.params = {
      sessionId: this.sessionId,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_SILENT_SYNC_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpExportCloseResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTotpExportClose,
    ]);

    await this.device.commands.typedCall(
      'DeviceTotpExportClose',
      'Success',
      { session_id: this.sessionId },
      { timeoutMs: this.params.timeoutMs }
    );

    return { closed: true };
  }
}
