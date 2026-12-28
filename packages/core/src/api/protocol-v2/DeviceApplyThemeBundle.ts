import { Buffer } from 'buffer';
import { createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { UI_REQUEST, createUiMessage } from '../../events/ui-request';
import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import {
  readPro2ThemeManifestEntry,
  signedResourceEntries,
} from '../../utils/pro2HostAssetPackage';
import {
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_PACKAGE_MAX_SIZE,
  getPro2ThemePackagePath,
  isPro2ThemeGuid,
  parsePro2ThemeManifest,
} from '../../utils/pro2Theme';
import { PORTFOLIO_PENDING_PATH, PORTFOLIO_UPDATE_MESSAGE_TYPE } from '../UploadPortfolio';
import { decodeCanonicalBase64 } from '../helpers/base64Data';
import { invalidParameter } from '../helpers/filesystemValidation';
import { readProtocolV2File } from '../helpers/protocolV2FileRead';
import { writeProtocolV2File } from '../helpers/protocolV2FileWrite';
import { ThemeWriteMethod } from './ThemeWriteMethod';

type Package = { packageBase64: string };

export type DeviceApplyThemeBundleParams = {
  guid: string;
  version?: string;
  portfolioGradient?: boolean;
  /** Null only when restoring the built-in theme (empty GUID). */
  theme: Package | null;
  /** Null explicitly requests a theme-only operation. */
  portfolio: Package | null;
  /** OKPP payload hash of the last acknowledged snapshot, hex encoded. */
  expectedPortfolioHash?: string;
};

export type DeviceApplyThemeBundleResponse = {
  themeGuid: string | null;
  portfolioStatus: 'updated' | 'not-requested' | 'stale' | 'unconfirmed';
};

export default class DeviceApplyThemeBundle extends ThemeWriteMethod<DeviceApplyThemeBundleParams> {
  getVersionRange() {
    return { model_pro2: { min: '1.0.3' } };
  }

  init() {
    const { guid, version, portfolioGradient, theme, portfolio, expectedPortfolioHash } =
      this.payload;
    if (
      guid === ''
        ? theme !== null
        : !isPro2ThemeGuid(guid) || !theme || typeof portfolioGradient !== 'boolean' || !version
    ) {
      throw invalidParameter('Invalid theme selection.');
    }
    if (
      portfolio !== null &&
      (!portfolio ||
        typeof expectedPortfolioHash !== 'string' ||
        !/^[a-f0-9]{128}$/.test(expectedPortfolioHash))
    ) {
      throw invalidParameter('Portfolio requires a confirmed snapshot.');
    }
    this.params = { guid, version, portfolioGradient, theme, portfolio, expectedPortfolioHash };
    this.unlockPolicy = 'unlock-before-run';
    this.protocolV2PreUnlockPinType = DeviceSessionPinType.Any;
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
  }

  private async prepareTheme() {
    const { theme, guid, version, portfolioGradient } = this.params;
    if (!theme) return undefined;
    const data = decodeCanonicalBase64({
      value: theme.packageBase64,
      parameterName: 'theme.packageBase64',
      maxBytes: PRO2_THEME_PACKAGE_MAX_SIZE,
    });
    const entries = signedResourceEntries(data, [1]);
    if (!entries.includes('theme.json')) throw invalidParameter('Invalid signed theme archive.');
    const bytes = await readPro2ThemeManifestEntry(
      (offset, length) => Promise.resolve(data.subarray(offset, offset + length)),
      data.length,
      PRO2_THEME_MANIFEST_MAX_SIZE
    );
    const manifest = bytes && parsePro2ThemeManifest(bytes);
    const icons: string[] = Object.values(PRO2_THEME_HERO_ICON_FILES);
    if (
      !manifest ||
      manifest.guid !== guid ||
      manifest.version !== version ||
      manifest.options?.portfolio_gradient !== portfolioGradient ||
      manifest.files.length + 1 !== entries.length ||
      !manifest.files.every(name => icons.includes(name) && entries.includes(name))
    ) {
      throw invalidParameter('Theme manifest does not match the selection.');
    }
    return data;
  }

  private async snapshotMatches() {
    const { data } = await readProtocolV2File({
      commands: this.device.commands,
      path: 'vol1:/portfolio/portfolio.okpkg',
      offset: 0x200,
      totalSize: 64,
      throwIfAborted: () => this.throwIfAborted(),
    });
    return Buffer.from(data).toString('hex') === this.params.expectedPortfolioHash;
  }

  async run(): Promise<DeviceApplyThemeBundleResponse> {
    const { guid, portfolio } = this.params;
    const themeBytes = await this.prepareTheme();
    const assets =
      portfolio &&
      decodeCanonicalBase64({
        value: portfolio.packageBase64,
        parameterName: 'portfolio.packageBase64',
        maxBytes: 64 * 1024,
      });
    if (assets) {
      const names = signedResourceEntries(assets, [1, 2]);
      if (names.length !== 1 || names[0] !== 'portfolio.json') {
        throw invalidParameter('Invalid signed Portfolio archive.');
      }
    }
    const info = await this.assertCapabilities();
    if (
      assets &&
      ![60804, PORTFOLIO_UPDATE_MESSAGE_TYPE].every(id => supportsProtocolV2Message(info, id))
    ) {
      throw createDeviceNotSupportMethodError(this.name, this.device.getCurrentFirmwareType());
    }
    const current = await this.readThemeGuid();
    const change = current !== guid;
    const totalBytes = (change && themeBytes ? themeBytes.length : 0) + (assets?.length ?? 0);
    let completed = 0;
    const write = async (path: string, data: Uint8Array) => {
      this.throwIfAborted();
      await writeProtocolV2File({
        commands: this.device.commands,
        path,
        data,
        overwrite: true,
        append: false,
        throwIfAborted: () => this.throwIfAborted(),
        onProgress: event => {
          const transferredBytes = completed + event.transferredBytes;
          this.postMessage?.(
            createUiMessage(UI_REQUEST.DEVICE_PROGRESS, {
              ...event,
              transferredBytes,
              totalBytes,
              progress: Math.floor((100 * transferredBytes) / totalBytes),
            })
          );
        },
      });
      completed += data.length;
    };
    if (change) {
      if (themeBytes) await write(getPro2ThemePackagePath(guid), themeBytes);
      const { themeGuid } = await this.confirmTheme(guid);
      if (themeGuid !== guid) return { themeGuid, portfolioStatus: 'unconfirmed' };
    }
    if (!assets) return { themeGuid: guid, portfolioStatus: 'not-requested' };
    // The snapshot may have changed during the device confirmation dialog.
    this.throwIfAborted();
    if (!(await this.snapshotMatches())) return { themeGuid: guid, portfolioStatus: 'stale' };
    await write(PORTFOLIO_PENDING_PATH, assets);
    if ((await this.readThemeGuid()) !== guid)
      return { themeGuid: null, portfolioStatus: 'unconfirmed' };
    if (!(await this.snapshotMatches())) return { themeGuid: guid, portfolioStatus: 'stale' };
    this.throwIfAborted();
    await this.device.commands.typedCall('PortfolioUpdate', 'Success', {});
    return { themeGuid: guid, portfolioStatus: 'updated' };
  }
}
