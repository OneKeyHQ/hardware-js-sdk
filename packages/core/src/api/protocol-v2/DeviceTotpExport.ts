import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST } from '../../constants/ui-request';
import DataManager from '../../data-manager/DataManager';
import { createUiMessage } from '../../events';
import { BaseMethod } from '../BaseMethod';
import {
  TOTP_CHUNK_TIMEOUT_MS,
  TOTP_EXPORT_AUTH_TIMEOUT_MS,
  TOTP_HOST_CHUNK_MAX,
  TOTP_MAX_ACCOUNTS_DEFAULT,
  TOTP_WIRE_IDS,
  allocateTotpBatchId,
  ensureMainPinUnlockedForTotp,
  ensureProtocolV2TotpMessagesSupported,
  formatTotpRecord,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { KnownDevice } from '../../types';
import type {
  DeviceTotpExportParams,
  DeviceTotpExportResult,
  TotpExportSecretItem,
} from './totpHelpers';

export default class DeviceTotpExport extends BaseMethod<DeviceTotpExportParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    if (DataManager.getSettings('isFrame') === true) {
      throw ERRORS.TypedError(
        HardwareErrorCode.DeviceNotSupportMethod,
        `Method [${this.name}] is not supported over the hosted iframe SDK.`
      );
    }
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
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_EXPORT_AUTH_TIMEOUT_MS),
    };
  }

  async protocolV2PreflightBeforeUnlock(): Promise<void> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [TOTP_WIRE_IDS.TotpExport]);
  }

  async run(): Promise<DeviceTotpExportResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [TOTP_WIRE_IDS.TotpExport]);

    // Ensure unlocked with main PIN before firmware opens Allow Export + fresh main PIN prompt.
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

    const batchId = allocateTotpBatchId(this.device);
    const accounts: TotpExportSecretItem[] = [];
    let expectedTotal: number | undefined;

    try {
      do {
        const offset = accounts.length;
        const { message } = await this.device.commands.typedCall(
          'TotpExport',
          'TotpExportResult',
          {
            batch_id: batchId,
            offset,
          },
          { timeoutMs: offset === 0 ? this.params.timeoutMs : TOTP_CHUNK_TIMEOUT_MS }
        );

        const pageTotal = message.total;
        const part = Array.isArray(message.records) ? message.records : [];
        if (expectedTotal === undefined) {
          expectedTotal = pageTotal;
        }

        if (
          typeof expectedTotal !== 'number' ||
          !Number.isInteger(expectedTotal) ||
          expectedTotal < 0 ||
          expectedTotal > TOTP_MAX_ACCOUNTS_DEFAULT ||
          pageTotal !== expectedTotal ||
          part.length > TOTP_HOST_CHUNK_MAX ||
          (part.length === 0 && expectedTotal > 0) ||
          accounts.length + part.length > expectedTotal
        ) {
          throw ERRORS.TypedError(
            HardwareErrorCode.ResponseUnexpectTypeError,
            'Invalid TotpExportResult page returned by device.'
          );
        }

        for (let i = 0; i < part.length; i += 1) {
          accounts.push(formatTotpRecord(part[i], offset + i));
        }
      } while (accounts.length < expectedTotal);
    } catch (error) {
      for (const item of accounts) {
        item.secretHex = '';
      }
      accounts.length = 0;
      throw error;
    }

    return {
      total: expectedTotal,
      batchId,
      accounts,
    };
  }
}
