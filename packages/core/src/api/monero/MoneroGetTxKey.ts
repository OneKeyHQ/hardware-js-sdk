import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { BaseMethod } from '../BaseMethod';
import { stripHexPrefix } from '../helpers/hexUtils';
import { serializedPath, validateStrictPath } from '../helpers/pathUtils';
import { invalidParameter, validateParams } from '../helpers/paramsValidator';
import { UI_REQUEST } from '../../constants/ui-request';
import { createMethodInteraction } from '../../protocols/protocol-v2/uiInteraction';
import { getMoneroVersionRange, validateMoneroNetworkType } from './helpers';

import type { MoneroGetTxKeyRequest } from '@onekeyfe/hd-transport';
import type {
  MoneroGetTxKeyParams,
  MoneroTxKeyReason,
  MoneroTxKeyResult,
} from '../../types/api/moneroGetTxKey';

const invalidResponse = (message: string) =>
  ERRORS.TypedError(HardwareErrorCode.CallMethodError, message);

const parseFixedHex = (value: unknown, name: string, bytes: number): string => {
  const hex = typeof value === 'string' ? stripHexPrefix(value) : '';
  const pattern = new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`);
  if (!pattern.test(hex)) {
    throw invalidParameter(`${name} must be a ${bytes}-byte hex string`);
  }
  return hex.toLowerCase();
};

const parseHexBytes = (value: unknown, name: string): string => {
  const hex = typeof value === 'string' ? stripHexPrefix(value) : '';
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw invalidParameter(`${name} must be a non-empty even-length hex string`);
  }
  return hex.toLowerCase();
};

const parseReason = (value: unknown): MoneroTxKeyReason => {
  if (value === undefined) return 0;
  if (value === 0 || value === 1) return value;
  throw invalidParameter('reason must be 0 (tx keys) or 1 (tx derivations)');
};

export default class MoneroGetTxKey extends BaseMethod<MoneroGetTxKeyRequest> {
  private reason: MoneroTxKeyReason = 0;

  getSupportedProtocols() {
    return ['V1', 'V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.strictCheckDeviceSupport = true;
    // Matches MoneroGetWatchKey: firmware asks for confirmation before exporting tx keys.
    this.protocolV2UiInteraction = createMethodInteraction(
      'public-key-confirmation',
      'moneroGetTxKey'
    );

    const payload = this.payload as MoneroGetTxKeyParams;
    validateParams(payload, [
      { name: 'path', required: true },
      { name: 'networkType', type: 'number' },
      { name: 'salt', required: true },
      { name: 'randMult', required: true },
      { name: 'txEncKeys', required: true },
      { name: 'txPrefixHash', required: true },
      { name: 'reason', type: 'number' },
      { name: 'viewPublicKey', type: 'string' },
    ]);

    this.reason = parseReason(payload.reason);
    const viewPublicKey =
      this.reason === 1 ? parseFixedHex(payload.viewPublicKey, 'viewPublicKey', 32) : undefined;

    this.params = {
      address_n: validateStrictPath(payload.path, 3),
      network_type: validateMoneroNetworkType(payload.networkType),
      salt1: parseFixedHex(payload.salt, 'salt', 32),
      salt2: parseFixedHex(payload.randMult, 'randMult', 32),
      tx_enc_keys: parseHexBytes(payload.txEncKeys, 'txEncKeys'),
      tx_prefix_hash: parseFixedHex(payload.txPrefixHash, 'txPrefixHash', 32),
      reason: this.reason,
      ...(viewPublicKey ? { view_public_key: viewPublicKey } : {}),
    };
  }

  getVersionRange() {
    return getMoneroVersionRange();
  }

  async run(): Promise<MoneroTxKeyResult> {
    const res = await this.device.commands.typedCall('MoneroGetTxKeyRequest', 'MoneroGetTxKeyAck', {
      ...this.params,
    });
    const { salt, tx_keys: txKeys, tx_derivations: txDerivations } = res.message;
    if (!salt) {
      throw invalidResponse('MoneroGetTxKeyAck is missing salt');
    }
    if (this.reason === 1) {
      if (!txDerivations) {
        throw invalidResponse('MoneroGetTxKeyAck is missing tx_derivations');
      }
      return {
        path: serializedPath(this.params.address_n),
        salt,
        txDerivations,
      };
    }
    if (!txKeys) {
      throw invalidResponse('MoneroGetTxKeyAck is missing tx_keys');
    }
    return {
      path: serializedPath(this.params.address_n),
      salt,
      txKeys,
    };
  }
}
