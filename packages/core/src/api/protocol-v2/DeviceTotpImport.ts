import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST } from '../../constants/ui-request';
import { createUiMessage } from '../../events';
import { BaseMethod } from '../BaseMethod';
import {
  TOTP_CHUNK_TIMEOUT_MS,
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_HOST_CHUNK_MAX,
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  allocateTotpBatchId,
  createTotpCapacityError,
  ensureMainPinUnlockedForTotp,
  ensureProtocolV2TotpMessagesSupported,
  normalizeImportAccounts,
  normalizeTimeoutMs,
  normalizeTotpMaxCount,
} from './totpHelpers';

import type { KnownDevice } from '../../types';
import type { DeviceTotpImportParams, DeviceTotpImportResult } from './totpHelpers';
import type { TotpRecord } from '@onekeyfe/hd-transport';

export default class DeviceTotpImport extends BaseMethod<DeviceTotpImportParams> {
  private normalizedRecords: TotpRecord[] = [];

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
    this.normalizedRecords = normalizeImportAccounts(rawAccounts);

    this.params = {
      accounts: rawAccounts,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_DEFAULT_CONFIRM_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTotpImportResult> {
    try {
      await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
        TOTP_WIRE_IDS.TotpCountGet,
        TOTP_WIRE_IDS.TotpImport,
      ]);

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

      // Preflight capacity check before staging records or triggering on-device confirmation.
      const { message: countMsg } = await this.device.commands.typedCall(
        'TotpCountGet',
        'TotpCount',
        {},
        { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
      );
      const maxCount = normalizeTotpMaxCount(countMsg.capacity);
      const usedCount = Math.max(0, countMsg.total ?? 0);
      const remainingCount = Math.max(0, maxCount - usedCount);
      const total = this.normalizedRecords.length;

      if (remainingCount === 0) {
        throw createTotpCapacityError('full', {
          usedCount,
          maxCount,
          requestedCount: total,
        });
      }
      if (total > remainingCount) {
        throw createTotpCapacityError('insufficient', {
          usedCount,
          maxCount,
          requestedCount: total,
        });
      }

      // Stream the whole batch in 1..2 record chunks using a strictly increasing batch_id
      // so every BLE frame stays well below the 2048-byte Protocol V2 limit.
      const batchId = allocateTotpBatchId(this.device);
      for (let offset = 0; offset < total; offset += TOTP_HOST_CHUNK_MAX) {
        const chunk = this.normalizedRecords.slice(offset, offset + TOTP_HOST_CHUNK_MAX);
        const isFinalChunk = offset + chunk.length >= total;
        const { message: reply } = await this.device.commands.typedCall(
          'TotpImport',
          'TotpImportResult',
          {
            batch_id: batchId,
            offset,
            total,
            records: chunk,
          },
          { timeoutMs: isFinalChunk ? this.params.timeoutMs : TOTP_CHUNK_TIMEOUT_MS }
        );

        if (!isFinalChunk) {
          if (reply.imported_count !== undefined && reply.imported_count !== null) {
            throw ERRORS.TypedError(
              HardwareErrorCode.ResponseUnexpectTypeError,
              'Unexpected imported_count in non-final TotpImport staging ACK.'
            );
          }
        } else {
          const importedCount = reply.imported_count;
          const nextUnknown = reply.next_unknown === true;
          if (
            typeof importedCount !== 'number' ||
            !Number.isInteger(importedCount) ||
            importedCount < 0 ||
            importedCount > total ||
            (importedCount === total && nextUnknown)
          ) {
            throw ERRORS.TypedError(
              HardwareErrorCode.ResponseUnexpectTypeError,
              'Invalid final TotpImportResult acknowledgement from device.'
            );
          }
          let finalUsedCount = Math.min(maxCount, usedCount + importedCount);
          let finalMaxCount = maxCount;
          if (nextUnknown) {
            // When next_unknown is true, the (importedCount + 1)-th record may have
            // already committed on SE before the response failed. Re-query live capacity;
            // if the follow-up query fails, conservatively include the uncertain slot so
            // callers never overestimate remaining capacity.
            try {
              const { message: refreshedCount } = await this.device.commands.typedCall(
                'TotpCountGet',
                'TotpCount',
                {},
                { timeoutMs: TOTP_SILENT_SYNC_TIMEOUT_MS }
              );
              finalMaxCount = normalizeTotpMaxCount(refreshedCount.capacity ?? maxCount);
              finalUsedCount = Math.min(
                finalMaxCount,
                Math.max(finalUsedCount, refreshedCount.total ?? 0)
              );
            } catch {
              finalUsedCount = Math.min(maxCount, usedCount + importedCount + 1);
            }
          }
          return {
            importedCount,
            nextUnknown,
            usedCount: finalUsedCount,
            maxCount: finalMaxCount,
            batchId,
          };
        }
      }

      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        'TotpImport loop exited unexpectedly.'
      );
    } finally {
      this.cleanupSensitiveMemory();
    }
  }

  private cleanupSensitiveMemory(): void {
    for (const item of this.normalizedRecords) {
      item.secret = '';
    }
    this.normalizedRecords = [];
  }
}
