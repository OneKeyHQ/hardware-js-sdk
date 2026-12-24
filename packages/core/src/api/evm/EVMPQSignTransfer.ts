import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { UI_REQUEST } from '../../constants/ui-request';
import { BaseMethod } from '../BaseMethod';
import { validateParams } from '../helpers/paramsValidator';
import {
  PQ_ACCOUNT_NONCE,
  PQ_ADDRESS_BYTES,
  PQ_AMOUNT,
  PQ_GAS_LIMIT,
  PQ_KIND_SIGNATURE,
  PQ_MAX_GAS_FEE,
  PQ_MAX_PRIORITY_FEE,
  PQ_SESSION_ID_BYTES,
  PQ_SIGNATURE_BYTES,
  assertPQUsbTransport,
  encodePQUint256Pair,
  encodePQUint64,
  normalizeFixedHexBytes,
  receivePQChunkedResult,
  validatePQBindingParams,
} from './pqUtils';

import type { DeviceFirmwareRange } from '../../types';
import type { EVMPQSignedTransfer } from '../../types/api/evmPQSignTransfer';
import type { EthereumPQSignTransferOneKey } from '@onekeyfe/hd-transport';

export default class EVMPQSignTransfer extends BaseMethod<EthereumPQSignTransferOneKey> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.strictCheckDeviceSupport = true;
    // Reuse the active USB session created by evmPQCreateSession without
    // prompting PIN/passphrase again; firmware rejects locked or changed sessions.
    this.useDevicePassphraseState = false;
    this.unlockPolicy = 'none';

    validateParams(this.payload, [
      { name: 'expectedAddress', type: 'string', required: true },
      { name: 'account', type: 'string', required: true },
      { name: 'token', type: 'string', required: true },
      { name: 'sessionId', type: 'string', required: true },
      { name: 'nonce', type: 'uint', required: true },
      { name: 'chainId', type: 'uint' },
      { name: 'recipient', type: 'string' },
      { name: 'amount', type: 'uint' },
      { name: 'accountNonce', type: 'uint' },
      { name: 'gasLimit', type: 'uint' },
      { name: 'maxGasFee', type: 'uint' },
      { name: 'maxPriorityFee', type: 'uint' },
      { name: 'keepSession', type: 'boolean' },
    ]);

    const binding = validatePQBindingParams(this.payload);
    const sessionId = normalizeFixedHexBytes(
      this.payload.sessionId,
      PQ_SESSION_ID_BYTES,
      'sessionId'
    );
    const recipient =
      this.payload.recipient === undefined
        ? binding.expected_address
        : normalizeFixedHexBytes(this.payload.recipient, PQ_ADDRESS_BYTES, 'recipient');

    const amountPair = encodePQUint256Pair(this.payload.amount ?? PQ_AMOUNT, 'amount');
    const accountNoncePair = encodePQUint256Pair(
      this.payload.accountNonce ?? PQ_ACCOUNT_NONCE,
      'accountNonce'
    );
    const nonce = encodePQUint64(this.payload.nonce, 'nonce', 0n);
    const gasLimit = encodePQUint64(this.payload.gasLimit ?? PQ_GAS_LIMIT, 'gasLimit', 1n);
    const maxGasFeePair = encodePQUint256Pair(
      this.payload.maxGasFee ?? PQ_MAX_GAS_FEE,
      'maxGasFee'
    );
    const maxPriorityFeePair = encodePQUint256Pair(
      this.payload.maxPriorityFee ?? PQ_MAX_PRIORITY_FEE,
      'maxPriorityFee'
    );

    if (maxPriorityFeePair.value > maxGasFeePair.value) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        'maxPriorityFee cannot exceed maxGasFee'
      );
    }

    this.params = {
      ...binding,
      session_id: sessionId,
      recipient,
      ...(amountPair.small !== undefined ? { amount: amountPair.small } : {}),
      ...(amountPair.large !== undefined ? { amount_be: amountPair.large } : {}),
      ...(accountNoncePair.small !== undefined ? { account_nonce: accountNoncePair.small } : {}),
      ...(accountNoncePair.large !== undefined ? { account_nonce_be: accountNoncePair.large } : {}),
      nonce,
      gas_limit: gasLimit,
      ...(maxGasFeePair.small !== undefined ? { max_gas_fee: maxGasFeePair.small } : {}),
      ...(maxGasFeePair.large !== undefined ? { max_gas_fee_be: maxGasFeePair.large } : {}),
      ...(maxPriorityFeePair.small !== undefined
        ? { max_priority_fee: maxPriorityFeePair.small }
        : {}),
      ...(maxPriorityFeePair.large !== undefined
        ? { max_priority_fee_be: maxPriorityFeePair.large }
        : {}),
    };
  }

  getVersionRange(): DeviceFirmwareRange {
    return {
      model_pro2: {
        min: '0.0.0',
      },
    };
  }

  async run(): Promise<EVMPQSignedTransfer> {
    try {
      assertPQUsbTransport(this.device);

      const commands = this.device.getCommands();
      const typedCall = commands.typedCall.bind(commands);

      const result = await receivePQChunkedResult({
        typedCall,
        initialType: 'EthereumPQSignTransferOneKey',
        initialMessage: { ...this.params },
        expectedKind: PQ_KIND_SIGNATURE,
        expectedTotal: PQ_SIGNATURE_BYTES,
        expectedOwner: this.params.expected_address,
        expectedSessionId: this.params.session_id,
      });

      return {
        sessionId: result.sessionId,
        owner: result.owner as string,
        algorithm: result.algorithm,
        pqSignature: result.dataHex,
        unsignedHash: result.unsignedHash as string,
        r: result.r as string,
        s: result.s as string,
        yParity: result.yParity as number,
      };
    } finally {
      if (this.payload.keepSession !== true) {
        this.device.keepSession = false;
      }
    }
  }
}
