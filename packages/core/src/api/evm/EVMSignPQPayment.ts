import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { EDeviceType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import DataManager from '../../data-manager/DataManager';
import { BaseMethod } from '../BaseMethod';
import { hexToBytes } from '../helpers/hexUtils';
import { invalidParameter } from '../helpers/paramsValidator';

import type { DeviceFirmwareRange } from '../../types';
import type { EVMSignedPQPayment, EVMSignPQPaymentParams } from '../../types/api/evmSignPQPayment';
import type { PQChunkOneKey } from '@onekeyfe/hd-transport';

const contract = '0x2b2570e5e802c19f62da053d29f26dc7d1e5aa0d';
const token = '0x03861b4891577b184fd1595aba05f5ba92fd6ffb';
const native = '0x0000000000000000000000000000000000000000';
const algorithm = 'leanSPHINCS:160-v1';
const options = { timeoutMs: 150_000 };

const hashText = (text: string) => bytesToHex(keccak_256(utf8ToBytes(text)));
const hashHex = (hex: string) => bytesToHex(keccak_256(hexToBytes(hex)));
const word = (hex: string) => hex.padStart(64, '0');

// All fields are static EIP-712 words. Bind the ephemeral key inside this
// device operation so no unrelated wallet command can interrupt the exchange.
function paymentDigest(
  { asset, recipient, amount, deadline, chainId }: EVMSignPQPaymentParams,
  key: string
) {
  const domain = hashHex(
    hashText('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)') +
      hashText('OneKeyPro2Lean160') +
      hashText('2') +
      word(chainId.toString(16)) +
      word(contract.slice(2))
  );
  const payment = hashHex(
    hashText(
      'Payment(bytes32 keyHash,address asset,address recipient,uint256 amount,uint256 deadline)'
    ) +
      hashHex(key) +
      word(asset.slice(2)) +
      word(recipient.slice(2)) +
      word(BigInt(amount).toString(16)) +
      word(deadline.toString(16))
  );
  return hashHex(`1901${domain}${payment}`);
}

function requireReply(ok: boolean): asserts ok {
  if (!ok)
    throw ERRORS.TypedError(
      HardwareErrorCode.ResponseUnexpectTypeError,
      'Invalid PQ payment response'
    );
}

export default class EVMSignPQPayment extends BaseMethod<EVMSignPQPaymentParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  getVersionRange(): DeviceFirmwareRange {
    return { model_pro2: { min: '1.0.0' } };
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [];
    this.strictCheckDeviceSupport = true;
    const { chainId, verifyingContract, asset, recipient, amount, deadline } = this.payload;
    if (
      !this.deviceId ||
      chainId !== 11155111 ||
      typeof verifyingContract !== 'string' ||
      verifyingContract.toLowerCase() !== contract ||
      typeof asset !== 'string' ||
      ![native, token].includes(asset.toLowerCase()) ||
      typeof recipient !== 'string' ||
      !/^0x[0-9a-fA-F]{40}$/.test(recipient) ||
      [native, contract].includes(recipient.toLowerCase()) ||
      typeof amount !== 'string' ||
      !/^[1-9][0-9]{0,15}$/.test(amount) ||
      BigInt(amount) > (asset === native ? BigInt('1000000000000000') : BigInt(10000000)) ||
      !Number.isSafeInteger(deadline) ||
      deadline <= 0
    ) {
      throw invalidParameter('Invalid Sepolia PQ payment');
    }
    this.params = { chainId, verifyingContract, asset, recipient, amount, deadline };
  }

  private async receive(initial: PQChunkOneKey, kind: 1 | 2, expectedId?: string) {
    const total = kind === 1 ? 40 : 6772;
    const id = initial.session_id;
    requireReply(
      typeof id === 'string' && /^[0-9a-fA-F]{32}$/.test(id) && (!expectedId || id === expectedId)
    );
    let chunk = initial;
    let data = '';
    for (;;) {
      this.throwIfAborted();
      const offset = data.length / 2;
      requireReply(
        chunk.session_id === id &&
          chunk.kind === kind &&
          chunk.offset === offset &&
          chunk.total === total &&
          typeof chunk.payload === 'string' &&
          chunk.payload.length === 2 * Math.min(1024, total - offset) &&
          /^[0-9a-fA-F]+$/.test(chunk.payload)
      );
      data += chunk.payload;
      const ack = { session_id: id, kind, next_offset: data.length / 2 };
      if (ack.next_offset === total) {
        const { message: done } = await this.device.commands.typedCall(
          'PQChunkAckOneKey',
          'PQDoneOneKey',
          ack,
          options
        );
        requireReply(done.session_id === id && done.kind === kind && done.algorithm === algorithm);
        return { id, data };
      }
      const next = await this.device.commands.typedCall(
        'PQChunkAckOneKey',
        'PQChunkOneKey',
        ack,
        options
      );
      chunk = next.message;
    }
  }

  async run(): Promise<EVMSignedPQPayment> {
    const env = DataManager.getSettings('env');
    if (
      !this.device.isProtocolV2() ||
      this.device.getCurrentDeviceType() !== EDeviceType.Pro2 ||
      !['desktop-webusb', 'webusb', 'node-usb'].includes(env)
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.DeviceNotSupportMethod,
        'Pro 2 USB Protocol V2 required'
      );
    }
    this.throwIfAborted();
    const initial = await this.device.commands.typedCall(
      'PQGetPublicKeyOneKey',
      'PQChunkOneKey',
      { padding: 0 },
      options
    );
    const key = await this.receive(initial.message, 1);
    const digest = paymentDigest(this.params, key.data);
    this.throwIfAborted();
    const signed = await this.device.commands.typedCall(
      'PQSignDigestOneKey',
      'PQChunkOneKey',
      { session_id: key.id, digest },
      options
    );
    const signature = await this.receive(signed.message, 2, key.id);
    return {
      algorithm,
      publicKey: `0x${key.data}`,
      digest: `0x${digest}`,
      signature: `0x${signature.data}`,
    };
  }
}
