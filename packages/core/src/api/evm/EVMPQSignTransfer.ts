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
  normalizeFixedHexBytes,
  receivePQChunkedResult,
  validateExactUint32,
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
      { name: 'nonce', type: 'number', required: true },
      { name: 'chainId', type: 'number' },
      { name: 'recipient', type: 'string' },
      { name: 'amount', type: 'number' },
      { name: 'accountNonce', type: 'number' },
      { name: 'gasLimit', type: 'number' },
      { name: 'maxGasFee', type: 'number' },
      { name: 'maxPriorityFee', type: 'number' },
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
        : normalizeFixedHexBytes(this.payload.recipient, PQ_ADDRESS_BYTES, 'recipient', {
            nonZero: true,
          });

    if (recipient !== binding.expected_address) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        'PQ demo requires recipient to equal expectedAddress'
      );
    }

    const amount = validateExactUint32(this.payload.amount ?? PQ_AMOUNT, PQ_AMOUNT, 'amount');
    const accountNonce = validateExactUint32(
      this.payload.accountNonce ?? PQ_ACCOUNT_NONCE,
      PQ_ACCOUNT_NONCE,
      'accountNonce'
    );
    const nonce = validateExactUint32(this.payload.nonce, undefined, 'nonce');
    const gasLimit = validateExactUint32(
      this.payload.gasLimit ?? PQ_GAS_LIMIT,
      PQ_GAS_LIMIT,
      'gasLimit'
    );
    const maxGasFee = validateExactUint32(
      this.payload.maxGasFee ?? PQ_MAX_GAS_FEE,
      PQ_MAX_GAS_FEE,
      'maxGasFee'
    );
    const maxPriorityFee = validateExactUint32(
      this.payload.maxPriorityFee ?? PQ_MAX_PRIORITY_FEE,
      PQ_MAX_PRIORITY_FEE,
      'maxPriorityFee'
    );

    this.params = {
      ...binding,
      session_id: sessionId,
      recipient,
      amount,
      account_nonce: accountNonce,
      nonce,
      gas_limit: gasLimit,
      max_gas_fee: maxGasFee,
      max_priority_fee: maxPriorityFee,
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
        owner: result.owner,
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
