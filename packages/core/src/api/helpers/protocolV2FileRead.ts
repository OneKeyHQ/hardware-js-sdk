import {
  PROTOCOL_V2_BLE_FILE_READ_CHUNK_SIZE,
  PROTOCOL_V2_WEBUSB_FILE_CHUNK_SIZE,
} from '@onekeyfe/hd-transport';
import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { DataManager } from '../../data-manager';
import { hexToBytes, isHexString, stripHexPrefix } from './hexUtils';
import { getRemainingProtocolV2TimeoutMs } from './protocolV2TimeoutBudget';

import type { DeviceCommands } from '../../device/DeviceCommands';

const MIN_FILE_READ_CHUNK_SIZE = 64;

export type ProtocolV2FileReadOptions = {
  commands: Pick<DeviceCommands, 'typedCall'> &
    Partial<Pick<DeviceCommands, 'isProtocolV2BleTransport'>>;
  path: string;
  offset?: number;
  totalSize?: number;
  chunkLen?: number;
  maxTotalSize?: number;
  allowMissing?: boolean;
  uiPercentage?: number;
  deadlineAt?: number;
  throwIfAborted?: () => void;
};

export type ProtocolV2FileReadResult = {
  path: string;
  offset: number;
  total_size: number;
  data: Uint8Array;
  chunks: number;
  lastMessage?: Record<string, unknown>;
};

export function getProtocolV2FileReadChunkLimit(
  commands?: Partial<Pick<DeviceCommands, 'isProtocolV2BleTransport'>>
): number {
  const env = DataManager.getSettings('env');
  if (commands?.isProtocolV2BleTransport?.() || (env && DataManager.isBleConnect(env))) {
    return PROTOCOL_V2_BLE_FILE_READ_CHUNK_SIZE;
  }
  return PROTOCOL_V2_WEBUSB_FILE_CHUNK_SIZE;
}

function normalizeChunkSize(value: unknown, maxChunkSize: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return maxChunkSize;
  return Math.min(Math.max(Math.floor(numeric), MIN_FILE_READ_CHUNK_SIZE), maxChunkSize);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  if (value && typeof value === 'object') {
    const longLike = value as { toNumber?: () => number };
    if (typeof longLike.toNumber === 'function') {
      const numeric = longLike.toNumber();
      return Number.isFinite(numeric) ? numeric : undefined;
    }
  }
  return undefined;
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') {
    const hex = stripHexPrefix(value);
    if (!hex) return new Uint8Array(0);
    if (!isHexString(hex) || hex.length % 2 !== 0) return new Uint8Array(0);
    return hexToBytes(hex);
  }
  return new Uint8Array(0);
}

function getDeviceTransferProgress(
  bytesBeforeChunk: number,
  bytesAfterChunk: number,
  totalBytes: number
) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return 100;
  }
  if (bytesBeforeChunk <= 0 && bytesAfterChunk < totalBytes) {
    return 0;
  }
  if (bytesAfterChunk >= totalBytes) {
    return 100;
  }
  return Math.min(Math.max(Math.ceil((bytesAfterChunk / totalBytes) * 100), 1), 99);
}

async function typedCallWithDeadline<TMessage = Record<string, unknown>>(
  commands: Pick<DeviceCommands, 'typedCall'>,
  requestType: Parameters<DeviceCommands['typedCall']>[0],
  responseType: Parameters<DeviceCommands['typedCall']>[1],
  params: Parameters<DeviceCommands['typedCall']>[2],
  deadlineAt: number | undefined
): Promise<{ message?: TMessage }> {
  if (deadlineAt === undefined) {
    return commands.typedCall(requestType, responseType, params) as Promise<{ message?: TMessage }>;
  }
  return commands.typedCall(requestType, responseType, params, {
    timeoutMs: getRemainingProtocolV2TimeoutMs(deadlineAt),
  }) as Promise<{ message?: TMessage }>;
}

/** Reads a Protocol V2 file across chunked FilesystemFileRead calls. */
export async function readProtocolV2File(
  options: ProtocolV2FileReadOptions & { allowMissing: true }
): Promise<ProtocolV2FileReadResult | null>;
export async function readProtocolV2File(
  options: ProtocolV2FileReadOptions
): Promise<ProtocolV2FileReadResult>;
export async function readProtocolV2File({
  commands,
  path,
  offset: startOffset = 0,
  totalSize: requestedLength = 0,
  chunkLen,
  maxTotalSize,
  allowMissing = false,
  uiPercentage,
  deadlineAt,
  throwIfAborted,
}: ProtocolV2FileReadOptions): Promise<ProtocolV2FileReadResult | null> {
  const chunkSize = normalizeChunkSize(chunkLen, getProtocolV2FileReadChunkLimit(commands));
  let totalLength = Number.isFinite(requestedLength) && requestedLength > 0 ? requestedLength : 0;

  if (totalLength === 0) {
    throwIfAborted?.();
    const pathInfoRes = await typedCallWithDeadline<{
      exist?: boolean;
      size?: unknown;
      directory?: boolean;
    }>(commands, 'FilesystemPathInfoQuery', 'FilesystemPathInfo', { path }, deadlineAt);
    if (!pathInfoRes.message?.exist && allowMissing) {
      return null;
    }
    const fileSize = toFiniteNumber(pathInfoRes.message?.size);
    if (!pathInfoRes.message?.exist || pathInfoRes.message?.directory) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `FilesystemFileRead path is not a file: ${path}`
      );
    }
    if (fileSize === undefined || fileSize < startOffset) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `FilesystemFileRead invalid offset ${startOffset} for ${path}`
      );
    }
    totalLength = fileSize - startOffset;
  }

  if (maxTotalSize !== undefined && totalLength > maxTotalSize) {
    throw ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      `FilesystemFileRead file ${path} (${totalLength} bytes) exceeds max limit of ${maxTotalSize} bytes.`
    );
  }

  const chunks: Uint8Array[] = [];
  let read = 0;
  let lastMessage: Record<string, unknown> | undefined;

  while (read < totalLength) {
    throwIfAborted?.();
    const readLen = Math.min(chunkSize, totalLength - read);
    const offset = startOffset + read;
    const progress = uiPercentage ?? getDeviceTransferProgress(read, read + readLen, totalLength);
    const res = await typedCallWithDeadline<Record<string, unknown>>(
      commands,
      'FilesystemFileRead',
      'FilesystemFile',
      {
        file: {
          path,
          offset,
          total_size: 0,
        },
        chunk_len: readLen,
        ui_percentage: progress,
      },
      deadlineAt
    );
    const data = toUint8Array(res.message?.data);
    lastMessage = res.message;

    if (data.byteLength === 0) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `FilesystemFileRead received empty data at offset ${offset}`
      );
    }

    chunks.push(data);
    read += data.byteLength;
  }

  const combined = new Uint8Array(read);
  let cursor = 0;
  chunks.forEach(chunk => {
    combined.set(chunk, cursor);
    cursor += chunk.byteLength;
  });

  return {
    path,
    offset: startOffset,
    total_size: totalLength,
    data: combined,
    chunks: chunks.length,
    ...(lastMessage ? { lastMessage } : {}),
  };
}
