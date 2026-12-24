import { BaseMethod } from './BaseMethod';
import {
  validateNonNegativeInteger,
  validateOptionalNonNegativeInteger,
  validateOptionalPercentage,
  validateProtocolV2FilesystemPath,
} from './helpers/filesystemValidation';
import { readProtocolV2File } from './helpers/protocolV2FileRead';

export type FileReadParams = {
  path: string;
  offset?: number;
  totalSize?: number;
  chunkLen?: number;
  uiPercentage?: number;
};

export default class FileRead extends BaseMethod<FileReadParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    // Protocol V2 (Pro2) only; Core rejects non-V2 devices.
    this.skipForceUpdateCheck = true;
    this.useDevicePassphraseState = false;
    const path = validateProtocolV2FilesystemPath(this.payload.path, 'path');
    this.params = {
      path,
      offset: validateNonNegativeInteger(this.payload.offset, 'offset', 0),
      totalSize: validateNonNegativeInteger(this.payload.totalSize, 'totalSize', 0),
      chunkLen: validateOptionalNonNegativeInteger(this.payload.chunkLen, 'chunkLen'),
      uiPercentage: validateOptionalPercentage(this.payload.uiPercentage, 'uiPercentage'),
    };
  }

  async run() {
    const result = await readProtocolV2File({
      commands: this.device.commands,
      path: this.params.path,
      offset: this.params.offset,
      totalSize: this.params.totalSize,
      chunkLen: this.params.chunkLen,
      uiPercentage: this.params.uiPercentage,
      throwIfAborted: () => this.throwIfAborted(),
    });

    return {
      ...result.lastMessage,
      path: result.path,
      offset: result.offset,
      total_size: result.total_size,
      data: result.data,
      chunks: result.chunks,
    };
  }
}
