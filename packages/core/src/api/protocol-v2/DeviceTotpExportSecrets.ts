import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { BaseMethod } from '../BaseMethod';
import {
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  formatTotpSecretItem,
  normalizeHexString,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { DeviceTotpExportSecretsParams, DeviceTotpExportSecretsResult } from './totpHelpers';

export default class DeviceTotpExportSecrets extends BaseMethod<DeviceTotpExportSecretsParams> {
  private sessionId = '';

  private recordIds: number[] = [];

  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2UiMode = 'none';

    this.sessionId = normalizeHexString(this.payload?.sessionId, 'sessionId');

    const rawRecordIds = this.payload?.recordIds;
    if (!Array.isArray(rawRecordIds) || rawRecordIds.length === 0) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        'Parameter [recordIds] must contain at least one selected record ID.'
      );
    }

    const deduped: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < rawRecordIds.length; i += 1) {
      const id = rawRecordIds[i];
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
        throw ERRORS.TypedError(
          HardwareErrorCode.CallMethodInvalidParameter,
          `Parameter [recordIds.${i}] must be a non-negative integer.`
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        deduped.push(id);
      }
    }
    this.recordIds = deduped;

    this.params = {
      sessionId: this.sessionId,
      recordIds: this.recordIds,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_DEFAULT_CONFIRM_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpExportSecretsResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTotpExportSecrets,
    ]);

    const { message } = await this.device.commands.typedCall(
      'DeviceTotpExportSecrets',
      'DeviceTotpExportSecretsAck',
      {
        session_id: this.sessionId,
        record_ids: this.recordIds,
      },
      { timeoutMs: this.params.timeoutMs }
    );

    return {
      sessionId: message.session_id || this.sessionId,
      accounts: (message.accounts ?? []).map((item, idx) =>
        formatTotpSecretItem(item, this.recordIds[idx] ?? 0)
      ),
    };
  }
}
