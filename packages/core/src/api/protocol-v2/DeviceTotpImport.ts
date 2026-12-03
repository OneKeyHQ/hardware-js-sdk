import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { BaseMethod } from '../BaseMethod';
import {
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_MAX_ACCOUNTS_DEFAULT,
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  createTotpCapacityError,
  ensureMainPinUnlockedForTotp,
  ensureProtocolV2TotpMessagesSupported,
  generateTotpRequestId,
  isRecoverableLostAckError,
  normalizeImportAccounts,
  normalizeTimeoutMs,
  wipeBytes,
} from './totpHelpers';

import type { DeviceTotpImportParams, DeviceTotpImportResult } from './totpHelpers';
import type { TotpAccountSecret } from '@onekeyfe/hd-transport';

export default class DeviceTotpImport extends BaseMethod<DeviceTotpImportParams> {
  private normalizedAccounts: TotpAccountSecret[] = [];

  private requestId = '';

  private rawSecretBuffers: Uint8Array[] = [];

  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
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

    const rawAccounts = this.payload?.accounts;
    if (Array.isArray(rawAccounts)) {
      this.rawSecretBuffers = rawAccounts
        .map(item => (item?.secret instanceof Uint8Array ? item.secret : undefined))
        .filter((buf): buf is Uint8Array => buf !== undefined);
    }

    this.normalizedAccounts = normalizeImportAccounts(rawAccounts);
    this.requestId =
      typeof this.payload?.requestId === 'string' && this.payload.requestId.trim().length > 0
        ? this.payload.requestId.trim()
        : generateTotpRequestId();

    this.params = {
      requestId: this.requestId,
      accounts: rawAccounts,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_DEFAULT_CONFIRM_TIMEOUT_MS),
      skipCapacityPreflight: this.payload?.skipCapacityPreflight === true,
    };
  }

  async run(): Promise<DeviceTotpImportResult> {
    try {
      await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
        TOTP_WIRE_IDS.DeviceTotpStatusGet,
        TOTP_WIRE_IDS.DeviceTotpImport,
      ]);

      // Preflight capacity check before requesting main PIN or on-device confirmation.
      if (!this.params.skipCapacityPreflight) {
        const { message: status } = await this.device.commands.typedCall(
          'DeviceTotpStatusGet',
          'DeviceTotpStatus',
          {},
          { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
        );
        const maxCount =
          typeof status.max_count === 'number' && status.max_count > 0
            ? status.max_count
            : TOTP_MAX_ACCOUNTS_DEFAULT;
        const usedCount = Math.max(0, status.used_count ?? 0);
        const remainingCount = Math.max(0, maxCount - usedCount);

        if (remainingCount === 0) {
          throw createTotpCapacityError('full', {
            usedCount,
            maxCount,
            requestedCount: this.normalizedAccounts.length,
          });
        }
        if (this.normalizedAccounts.length > remainingCount) {
          throw createTotpCapacityError('insufficient', {
            usedCount,
            maxCount,
            requestedCount: this.normalizedAccounts.length,
          });
        }
      }

      // Enforce main PIN (attach-to-PIN sessions are only allowed to view TOTP codes on device).
      await ensureMainPinUnlockedForTotp(this.device, this.name);

      try {
        const { message } = await this.device.commands.typedCall(
          'DeviceTotpImport',
          'DeviceTotpImportAck',
          {
            request_id: this.requestId,
            accounts: this.normalizedAccounts,
            require_main_pin: true,
          },
          { timeoutMs: this.params.timeoutMs }
        );

        const maxCount =
          typeof message.max_count === 'number' && message.max_count > 0
            ? message.max_count
            : TOTP_MAX_ACCOUNTS_DEFAULT;
        return {
          importedCount: message.imported_count,
          usedCount: message.used_count,
          maxCount,
          requestId: message.request_id || this.requestId,
        };
      } catch (error) {
        // Never auto-retry write on lost ACK (would duplicate non-deduplicated TOTP accounts).
        // Instead, query DeviceTotpStatus once to check whether firmware already committed this requestId.
        if (isRecoverableLostAckError(error)) {
          try {
            const { message: status } = await this.device.commands.typedCall(
              'DeviceTotpStatusGet',
              'DeviceTotpStatus',
              {},
              { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
            );
            if (status.last_import_request_id === this.requestId) {
              const maxCount =
                typeof status.max_count === 'number' && status.max_count > 0
                  ? status.max_count
                  : TOTP_MAX_ACCOUNTS_DEFAULT;
              return {
                importedCount: this.normalizedAccounts.length,
                usedCount: status.used_count,
                maxCount,
                requestId: this.requestId,
                verifiedByStatusFallback: true,
              };
            }
          } catch {
            // Preserve the original transport/timeout error if status probe also fails.
          }
        }
        throw error;
      }
    } finally {
      this.cleanupSensitiveMemory();
    }
  }

  private cleanupSensitiveMemory(): void {
    for (const buf of this.rawSecretBuffers) {
      wipeBytes(buf);
    }
    this.rawSecretBuffers = [];
    for (const item of this.normalizedAccounts) {
      item.secret = '';
    }
    this.normalizedAccounts = [];
  }
}
