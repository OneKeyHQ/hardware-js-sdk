import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST } from '../../constants/ui-request';
import { createUiMessage } from '../../events';
import { BaseMethod } from '../BaseMethod';
import {
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  createTotpCapacityError,
  ensureMainPinUnlockedForTotp,
  ensureProtocolV2TotpMessagesSupported,
  generateTotpRequestId,
  isRecoverableLostAckError,
  normalizeImportAccounts,
  normalizeTimeoutMs,
  normalizeTotpMaxCount,
} from './totpHelpers';

import type { KnownDevice } from '../../types';
import type { DeviceTotpImportParams, DeviceTotpImportResult } from './totpHelpers';
import type { TotpAccountSecret } from '@onekeyfe/hd-transport';

export default class DeviceTotpImport extends BaseMethod<DeviceTotpImportParams> {
  private normalizedAccounts: TotpAccountSecret[] = [];

  private requestId = '';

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

    const rawAccounts = this.payload?.accounts;
    // Normalize into SDK-owned payloads without mutating or retaining caller-owned Uint8Array buffers.
    this.normalizedAccounts = normalizeImportAccounts(rawAccounts);
    this.requestId =
      typeof this.payload?.requestId === 'string' && this.payload.requestId.trim().length > 0
        ? this.payload.requestId.trim()
        : generateTotpRequestId();

    this.params = {
      requestId: this.requestId,
      accounts: rawAccounts,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_DEFAULT_CONFIRM_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpImportResult> {
    try {
      await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
        TOTP_WIRE_IDS.DeviceTotpStatusGet,
        TOTP_WIRE_IDS.DeviceTotpImport,
      ]);

      // Preflight status query: reconcile already-committed requestId first (so retrying
      // after a lost ACK succeeds even if that write filled the remaining slots), then
      // validate capacity before requesting main PIN or on-device confirmation.
      const { message: status } = await this.device.commands.typedCall(
        'DeviceTotpStatusGet',
        'DeviceTotpStatus',
        {},
        { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
      );
      const maxCount = normalizeTotpMaxCount(status.max_count);
      const usedCount = Math.max(0, status.used_count ?? 0);

      if (status.last_import_request_id && status.last_import_request_id === this.requestId) {
        return {
          importedCount: this.normalizedAccounts.length,
          usedCount,
          maxCount,
          requestId: this.requestId,
          verifiedByStatusFallback: true,
        };
      }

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

      // Enforce main PIN (attach-to-PIN sessions are only allowed to view TOTP codes on device).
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

        const ackMaxCount = normalizeTotpMaxCount(message.max_count);
        return {
          importedCount: message.imported_count,
          usedCount: message.used_count,
          maxCount: ackMaxCount,
          requestId: message.request_id || this.requestId,
        };
      } catch (error) {
        // Never auto-retry write on lost ACK (would duplicate non-deduplicated TOTP accounts).
        // Instead, query DeviceTotpStatus once to check whether firmware already committed this requestId.
        if (isRecoverableLostAckError(error)) {
          try {
            const { message: probeStatus } = await this.device.commands.typedCall(
              'DeviceTotpStatusGet',
              'DeviceTotpStatus',
              {},
              { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
            );
            if (probeStatus.last_import_request_id === this.requestId) {
              const probeMaxCount = normalizeTotpMaxCount(probeStatus.max_count);
              return {
                importedCount: this.normalizedAccounts.length,
                usedCount: probeStatus.used_count,
                maxCount: probeMaxCount,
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
    for (const item of this.normalizedAccounts) {
      item.secret = '';
    }
    this.normalizedAccounts = [];
  }
}
