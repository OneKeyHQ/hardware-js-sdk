import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';

import { supportsProtocolV2Message } from '../protocols/protocol-v2/features';
import { decodeCanonicalBase64 } from './helpers/base64Data';
import { invalidParameter } from './helpers/filesystemValidation';
import FileWrite from './FileWrite';

export type UploadPortfolioParams = {
  packageBase64: string;
  /** Pin a prepared asset package to a live theme, including the built-in empty GUID. */
  expectedThemeGuid?: string;
  timeoutMs?: number | string;
  /** Controls transfer progress UI events. Defaults to `silent`. */
  uiMode?: 'silent' | 'progress';
};

export const PORTFOLIO_PENDING_PATH = 'vol1:/portfolio/portfolio.okpkg.pending';
const PORTFOLIO_CHUNK_SIZE = 2048;
const PORTFOLIO_PACKAGE_MAX_BYTES = 128 * 1024;
const FILESYSTEM_FILE_WRITE_MESSAGE_TYPE = 60805;
export const PORTFOLIO_UPDATE_MESSAGE_TYPE = 61400;

export default class UploadPortfolio extends FileWrite {
  getVersionRange() {
    // Pro2 and Neo rotated the Portfolio verification key in firmware 1.0.3.
    return { model_pro2: { min: '1.0.3' } };
  }

  init() {
    const { packageBase64, timeoutMs, uiMode = 'silent' } = this.payload as UploadPortfolioParams;
    const packageBytes = decodeCanonicalBase64({
      value: packageBase64,
      parameterName: 'packageBase64',
      maxBytes: PORTFOLIO_PACKAGE_MAX_BYTES,
    });
    this.payload = {
      ...this.payload,
      path: PORTFOLIO_PENDING_PATH,
      offset: 0,
      data: packageBytes,
      chunkSize: PORTFOLIO_CHUNK_SIZE,
      overwrite: true,
      append: false,
      emitProgress: uiMode === 'progress',
      timeoutMs,
    };
    super.init();
    this.unlockPolicy = 'none';
    this.protocolV2UiMode = uiMode === 'progress' ? 'auto' : 'none';
  }

  async run() {
    const protocolInfo = await this.device.ensureProtocolV2RuntimeContext();
    const hasFileWrite = supportsProtocolV2Message(
      protocolInfo,
      FILESYSTEM_FILE_WRITE_MESSAGE_TYPE
    );
    const hasPortfolioUpdate = supportsProtocolV2Message(
      protocolInfo,
      PORTFOLIO_UPDATE_MESSAGE_TYPE
    );
    if (!hasFileWrite || !hasPortfolioUpdate) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }

    const { expectedThemeGuid } = this.payload;
    const assertTheme = async () => {
      if (expectedThemeGuid === undefined) return;
      const { message } = await this.device.commands.typedCall(
        'DeviceSettingsGet',
        'DeviceSettings',
        {}
      );
      if (message.theme_guid !== expectedThemeGuid) {
        throw invalidParameter('Active theme changed before Portfolio upload.');
      }
    };
    await assertTheme();
    const stagedFile = await super.run();
    this.throwIfAborted();
    await assertTheme();
    this.throwIfAborted();
    await this.device.commands.typedCall('PortfolioUpdate', 'Success', {});
    return {
      ...stagedFile,
      portfolioUpdated: true,
    };
  }
}
