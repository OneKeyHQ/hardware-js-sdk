import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import DataManager from '../../data-manager/DataManager';
import { invalidParameter } from '../helpers/paramsValidator';
import { validateStrictPath } from '../helpers/pathUtils';

import type {
  EthereumPQChunkAckOneKey,
  EthereumPQChunkOneKey,
  EthereumPQCreateSessionOneKey,
  EthereumPQDoneOneKey,
  EthereumPQSignTransferOneKey,
  MessageResponse,
  PQChunkAckOneKey,
  PQChunkOneKey,
  PQDoneOneKey,
  PQGetPublicKeyOneKey,
  PQSignDigestOneKey,
  TransportCallOptions,
  TypedCall,
} from '@onekeyfe/hd-transport';
import type { Device } from '../../device/Device';

export const PQ_FIXED_PATH = [0x8000002c, 0x8000003c, 0x80000000, 0, 0] as const;
export const PQ_CHAIN_ID = 31337;
export const PQ_AMOUNT = 1_000_000;
export const PQ_ACCOUNT_NONCE = 0;
export const PQ_GAS_LIMIT = 1_000_000;
export const PQ_MAX_GAS_FEE = 2_000_000_000;
export const PQ_MAX_PRIORITY_FEE = 100_000_000;
export const PQ_ALGORITHM = 'leanSPHINCS:160-v1' as const;
export const PQ_CHUNK_BYTES = 1024;
export const PQ_DIGEST_TIMEOUT_MS = 150_000;
export const PQ_KIND_PUBLIC_KEY = 1;
export const PQ_KIND_SIGNATURE = 2;
export const PQ_PUBLIC_KEY_BYTES = 40;
export const PQ_SIGNATURE_BYTES = 6772;
export const PQ_SESSION_ID_BYTES = 16;
export const PQ_ADDRESS_BYTES = 20;
export const PQ_HASH_BYTES = 32;

const PQ_ZERO_ADDRESS = '00'.repeat(PQ_ADDRESS_BYTES);
export const PQ_UINT64_MAX = BigInt('0xffffffffffffffff');
export const PQ_UINT256_MAX = BigInt(
  '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
);

export function normalizeFixedHexBytes(
  value: unknown,
  byteLength: number,
  fieldName: string,
  options?: {
    nonZero?: boolean;
    errorCode?: (typeof HardwareErrorCode)[keyof typeof HardwareErrorCode];
  }
): string {
  const throwErr = (message: string): never => {
    if (options?.errorCode !== undefined) {
      throw ERRORS.TypedError(options.errorCode, message);
    }
    throw invalidParameter(message);
  };

  if (typeof value !== 'string') {
    throwErr(`${fieldName} must be a hex string`);
  }
  const clean = value.replace(/^0[xX]/, '');
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length !== byteLength * 2) {
    throwErr(`${fieldName} must be exactly ${byteLength} bytes`);
  }
  const lower = clean.toLowerCase();
  if (options?.nonZero && lower === '00'.repeat(byteLength)) {
    throwErr(`${fieldName} must be non-zero`);
  }
  return lower;
}

export function normalizeEvenHexBytes(
  value: unknown,
  fieldName: string,
  errorCode = HardwareErrorCode.ResponseUnexpectTypeError
): string {
  if (typeof value !== 'string') {
    throw ERRORS.TypedError(errorCode, `${fieldName} must be a hex string`);
  }
  const clean = value.replace(/^0[xX]/, '');
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw ERRORS.TypedError(errorCode, `${fieldName} must be valid hex bytes`);
  }
  return clean.toLowerCase();
}

export function validatePQPath(path: unknown): number[] {
  if (path === undefined) {
    return [...PQ_FIXED_PATH];
  }
  const addressN = validateStrictPath(path as string | number[], 1);
  if (addressN.length > 5) {
    throw invalidParameter('PQ transfer path supports at most 5 BIP-32 levels');
  }
  return addressN;
}

export function parsePQBigInt(
  value: unknown,
  fieldName: string,
  min = 0n,
  max = PQ_UINT256_MAX
): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw invalidParameter(`${fieldName} must be a safe integer number or decimal string`);
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw invalidParameter(`${fieldName} must be a non-negative integer`);
    }
    parsed = BigInt(trimmed);
  } else {
    throw invalidParameter(`${fieldName} must be an integer value`);
  }

  if (parsed < min || parsed > max) {
    throw invalidParameter(`${fieldName} must be between ${min.toString()} and ${max.toString()}`);
  }
  return parsed;
}

export function encodePQUint64(value: unknown, fieldName: string, min = 0n): string {
  return parsePQBigInt(value, fieldName, min, PQ_UINT64_MAX).toString(10);
}

export function encodePQUint256Pair(
  value: unknown,
  fieldName: string
): { value: bigint; small?: string; large?: string } {
  const big = parsePQBigInt(value, fieldName, 0n, PQ_UINT256_MAX);
  if (big <= PQ_UINT64_MAX) {
    return {
      value: big,
      small: big.toString(10),
    };
  }
  let hex = big.toString(16);
  if (hex.length % 2 !== 0) {
    hex = `0${hex}`;
  }
  return {
    value: big,
    large: hex,
  };
}

export function validatePQBindingParams(payload: Record<string, unknown>): {
  address_n: number[];
  expected_address: string;
  chain_id: string;
  account: string;
  token: string;
} {
  const addressN = validatePQPath(payload.path);
  const chainId = encodePQUint64(payload.chainId ?? PQ_CHAIN_ID, 'chainId', 1n);

  const expectedAddress = normalizeFixedHexBytes(
    payload.expectedAddress,
    PQ_ADDRESS_BYTES,
    'expectedAddress',
    { nonZero: true }
  );
  const account = normalizeFixedHexBytes(payload.account, PQ_ADDRESS_BYTES, 'account', {
    nonZero: true,
  });
  const token = normalizeFixedHexBytes(payload.token, PQ_ADDRESS_BYTES, 'token', {
    nonZero: true,
  });

  if (
    expectedAddress === account ||
    expectedAddress === token ||
    account === token ||
    account === PQ_ZERO_ADDRESS ||
    token === PQ_ZERO_ADDRESS
  ) {
    throw invalidParameter(
      'expectedAddress, account, and token must be distinct non-zero addresses'
    );
  }

  return {
    address_n: addressN,
    expected_address: expectedAddress,
    chain_id: chainId,
    account,
    token,
  };
}

export function assertPQUsbTransport(device: Pick<Device, 'isProtocolV2'>): void {
  if (!device.isProtocolV2()) {
    throw ERRORS.TypedError(
      HardwareErrorCode.DeviceNotSupportMethod,
      'PQ demo requires Protocol V2'
    );
  }
  const env = DataManager.getSettings('env');
  if (DataManager.isBleConnect(env)) {
    throw ERRORS.TypedError(
      HardwareErrorCode.DeviceNotSupportMethod,
      'PQ demo is only supported over USB Protocol V2'
    );
  }
}

export type PQChunkStreamResult = {
  sessionId: string;
  owner?: string;
  algorithm: typeof PQ_ALGORITHM;
  dataHex: string;
  unsignedHash?: string;
  r?: string;
  s?: string;
  yParity?: number;
};

type ReceivePQChunkedResultParams =
  | {
      typedCall: TypedCall;
      initialType: 'EthereumPQCreateSessionOneKey';
      initialMessage: EthereumPQCreateSessionOneKey;
      expectedKind: typeof PQ_KIND_PUBLIC_KEY;
      expectedTotal: typeof PQ_PUBLIC_KEY_BYTES;
      expectedOwner: string;
      expectedSessionId?: undefined;
    }
  | {
      typedCall: TypedCall;
      initialType: 'EthereumPQSignTransferOneKey';
      initialMessage: EthereumPQSignTransferOneKey;
      expectedKind: typeof PQ_KIND_SIGNATURE;
      expectedTotal: typeof PQ_SIGNATURE_BYTES;
      expectedOwner: string;
      expectedSessionId: string;
    }
  | {
      typedCall: TypedCall;
      initialType: 'PQGetPublicKeyOneKey';
      initialMessage: PQGetPublicKeyOneKey;
      expectedKind: typeof PQ_KIND_PUBLIC_KEY;
      expectedTotal: typeof PQ_PUBLIC_KEY_BYTES;
      expectedOwner?: undefined;
      expectedSessionId?: undefined;
      timeoutMs?: number;
    }
  | {
      typedCall: TypedCall;
      initialType: 'PQSignDigestOneKey';
      initialMessage: PQSignDigestOneKey;
      expectedKind: typeof PQ_KIND_SIGNATURE;
      expectedTotal: typeof PQ_SIGNATURE_BYTES;
      expectedOwner?: undefined;
      expectedSessionId: string;
      timeoutMs?: number;
    };

type GenericPQChunkPayload = {
  session_id: string;
  kind: number;
  total: number;
  offset: number;
  payload: string;
};

type GenericPQDonePayload = {
  session_id: string;
  kind: number;
  algorithm: string;
  owner?: string;
  unsigned_hash?: string;
  r?: string;
  s?: string;
  y_parity?: number;
};

export async function receivePQChunkedResult(
  params: ReceivePQChunkedResultParams
): Promise<PQChunkStreamResult> {
  const { typedCall, initialType, expectedKind, expectedTotal, expectedOwner, expectedSessionId } =
    params;

  const isDigestProtocol =
    initialType === 'PQGetPublicKeyOneKey' || initialType === 'PQSignDigestOneKey';
  const chunkType = isDigestProtocol ? 'PQChunkOneKey' : 'EthereumPQChunkOneKey';
  const doneType = isDigestProtocol ? 'PQDoneOneKey' : 'EthereumPQDoneOneKey';
  const callOptions: TransportCallOptions | undefined =
    isDigestProtocol && params.timeoutMs ? { timeoutMs: params.timeoutMs } : undefined;

  const chunks: string[] = [];
  let receivedBytes = 0;
  let sessionId = expectedSessionId;

  const responseErr = (message: string): never => {
    chunks.length = 0;
    throw ERRORS.TypedError(HardwareErrorCode.ResponseUnexpectTypeError, message);
  };

  try {
    let response: MessageResponse<
      'EthereumPQChunkOneKey' | 'EthereumPQDoneOneKey' | 'PQChunkOneKey' | 'PQDoneOneKey'
    >;
    if (params.initialType === 'EthereumPQCreateSessionOneKey') {
      response = await typedCall(
        params.initialType,
        'EthereumPQChunkOneKey',
        params.initialMessage
      );
    } else if (params.initialType === 'EthereumPQSignTransferOneKey') {
      response = await typedCall(
        params.initialType,
        'EthereumPQChunkOneKey',
        params.initialMessage
      );
    } else if (params.initialType === 'PQGetPublicKeyOneKey') {
      response = await typedCall(
        params.initialType,
        'PQChunkOneKey',
        params.initialMessage,
        callOptions
      );
    } else {
      response = await typedCall(
        params.initialType,
        'PQChunkOneKey',
        params.initialMessage,
        callOptions
      );
    }

    while (response.type === chunkType) {
      const chunk = response.message as
        | EthereumPQChunkOneKey
        | PQChunkOneKey as GenericPQChunkPayload;
      const chunkSessionId = normalizeFixedHexBytes(
        chunk.session_id,
        PQ_SESSION_ID_BYTES,
        `${chunkType}.session_id`,
        { errorCode: HardwareErrorCode.ResponseUnexpectTypeError }
      );
      if (sessionId === undefined) {
        if (chunk.offset !== 0) {
          responseErr('PQ first chunk offset must be 0');
        }
        sessionId = chunkSessionId;
      } else if (chunkSessionId !== sessionId) {
        responseErr('PQ chunk session_id mismatch');
      }

      if (chunk.kind !== expectedKind) {
        responseErr(`Unexpected PQ chunk kind: ${String(chunk.kind)}`);
      }
      if (chunk.total !== expectedTotal) {
        responseErr(`Unexpected PQ chunk total: ${String(chunk.total)}`);
      }
      if (chunk.offset !== receivedBytes) {
        responseErr(`Unexpected PQ chunk offset: ${String(chunk.offset)} != ${receivedBytes}`);
      }

      const payloadHex = normalizeEvenHexBytes(chunk.payload, `${chunkType}.payload`);
      const payloadByteLength = payloadHex.length / 2;
      const expectedPayloadByteLength = Math.min(PQ_CHUNK_BYTES, expectedTotal - chunk.offset);
      if (payloadByteLength <= 0 || payloadByteLength !== expectedPayloadByteLength) {
        responseErr(
          `Unexpected PQ chunk payload length: ${payloadByteLength} != ${expectedPayloadByteLength}`
        );
      }

      chunks.push(payloadHex);
      receivedBytes += payloadByteLength;

      if (isDigestProtocol) {
        const ackMessage: PQChunkAckOneKey = {
          session_id: sessionId,
          kind: expectedKind,
          next_offset: receivedBytes,
        };
        const expectedNext = receivedBytes < expectedTotal ? 'PQChunkOneKey' : 'PQDoneOneKey';
        response = await typedCall('PQChunkAckOneKey', expectedNext, ackMessage, callOptions);
      } else {
        const ackMessage: EthereumPQChunkAckOneKey = {
          session_id: sessionId,
          kind: expectedKind,
          next_offset: receivedBytes,
        };
        const expectedNext =
          receivedBytes < expectedTotal ? 'EthereumPQChunkOneKey' : 'EthereumPQDoneOneKey';
        response = await typedCall('EthereumPQChunkAckOneKey', expectedNext, ackMessage);
      }
    }

    if (response.type !== doneType) {
      responseErr(`Unexpected PQ final response type: ${String(response.type)}`);
    }

    if (receivedBytes !== expectedTotal || sessionId === undefined) {
      responseErr(`Incomplete PQ payload: ${receivedBytes} != ${expectedTotal}`);
    }

    const done = response.message as EthereumPQDoneOneKey | PQDoneOneKey as GenericPQDonePayload;
    const doneSessionId = normalizeFixedHexBytes(
      done.session_id,
      PQ_SESSION_ID_BYTES,
      `${doneType}.session_id`,
      { errorCode: HardwareErrorCode.ResponseUnexpectTypeError }
    );
    if (doneSessionId !== sessionId) {
      responseErr('PQ done session_id mismatch');
    }
    if (done.kind !== expectedKind) {
      responseErr(`Unexpected PQ done kind: ${String(done.kind)}`);
    }
    if (done.algorithm !== PQ_ALGORITHM) {
      responseErr(`Unexpected PQ algorithm: ${String(done.algorithm)}`);
    }

    const assembledHex = chunks.join('');
    if (assembledHex.length !== expectedTotal * 2) {
      responseErr(`PQ payload length mismatch: ${assembledHex.length / 2} != ${expectedTotal}`);
    }

    if (isDigestProtocol) {
      return {
        sessionId: `0x${sessionId}`,
        algorithm: PQ_ALGORITHM,
        dataHex: `0x${assembledHex}`,
      };
    }

    const doneOwner = normalizeFixedHexBytes(
      done.owner,
      PQ_ADDRESS_BYTES,
      'EthereumPQDoneOneKey.owner',
      { errorCode: HardwareErrorCode.ResponseUnexpectTypeError }
    );
    if (doneOwner !== expectedOwner) {
      responseErr('PQ done owner does not match expectedAddress');
    }

    if (expectedKind === PQ_KIND_PUBLIC_KEY) {
      if (done.unsigned_hash != null || done.r != null || done.s != null || done.y_parity != null) {
        responseErr('PQ kind 1 done message must not carry signature fields');
      }
      return {
        sessionId: `0x${sessionId}`,
        owner: `0x${doneOwner}`,
        algorithm: PQ_ALGORITHM,
        dataHex: `0x${assembledHex}`,
      };
    }

    const unsignedHash = normalizeFixedHexBytes(
      done.unsigned_hash,
      PQ_HASH_BYTES,
      'EthereumPQDoneOneKey.unsigned_hash',
      { errorCode: HardwareErrorCode.ResponseUnexpectTypeError }
    );
    const r = normalizeFixedHexBytes(done.r, PQ_HASH_BYTES, 'EthereumPQDoneOneKey.r', {
      errorCode: HardwareErrorCode.ResponseUnexpectTypeError,
    });
    const s = normalizeFixedHexBytes(done.s, PQ_HASH_BYTES, 'EthereumPQDoneOneKey.s', {
      errorCode: HardwareErrorCode.ResponseUnexpectTypeError,
    });
    if (done.y_parity !== 0 && done.y_parity !== 1) {
      responseErr(`Invalid PQ y_parity: ${String(done.y_parity)}`);
    }

    return {
      sessionId: `0x${sessionId}`,
      owner: `0x${doneOwner}`,
      algorithm: PQ_ALGORITHM,
      dataHex: `0x${assembledHex}`,
      unsignedHash: `0x${unsignedHash}`,
      r: `0x${r}`,
      s: `0x${s}`,
      yParity: done.y_parity,
    };
  } catch (error) {
    chunks.length = 0;
    throw error;
  }
}
