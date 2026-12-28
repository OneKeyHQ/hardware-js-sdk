import type {
  DeviceApplyThemeBundleParams,
  DeviceApplyThemeBundleResponse,
} from '../../api/protocol-v2/DeviceApplyThemeBundle';
import type { CommonParams, Response } from '../params';
import type { OnboardingStatus, Success } from '@onekeyfe/hd-transport';
import type { DeviceRebootParams } from '../../api/protocol-v2/helpers';
import type { UploadPortfolioParams } from '../../api/UploadPortfolio';
import type {
  DeviceUploadWallpaperParams,
  DeviceUploadWallpaperResponse,
} from '../../api/protocol-v2/DeviceUploadWallpaper';
import type {
  DeviceGetThemeParams,
  DeviceGetThemeResponse,
} from '../../api/protocol-v2/DeviceGetTheme';
import type {
  DeviceUploadThemeParams,
  DeviceUploadThemeResponse,
} from '../../api/protocol-v2/DeviceUploadTheme';
import type {
  DeviceResetThemeParams,
  DeviceResetThemeResponse,
} from '../../api/protocol-v2/DeviceResetTheme';
import type {
  DeviceUploadNftParams,
  DeviceUploadNftResponse,
} from '../../api/protocol-v2/DeviceUploadNft';
import type {
  DeviceTimeGetParams,
  DeviceTimeGetResult,
  DeviceTimeSyncModeInput,
  DeviceTimeSyncModeName,
  DeviceTimeSyncParams,
  DeviceTimeSyncResult,
  DeviceTotpExportParams,
  DeviceTotpExportResult,
  DeviceTotpGetStatusParams,
  DeviceTotpImportParams,
  DeviceTotpImportResult,
  DeviceTotpStatusResult,
  TotpAccountImportInput,
  TotpAlgorithmInput,
  TotpAlgorithmName,
  TotpDigitsValue,
  TotpExportSecretItem,
} from '../../api/protocol-v2/totpHelpers';

// Re-export implementation parameter types as the single source of truth.
export type { DeviceRebootParams, RebootTypeInput } from '../../api/protocol-v2/helpers';
export type { UploadPortfolioParams } from '../../api/UploadPortfolio';
export type {
  DeviceUploadWallpaperParams,
  DeviceUploadWallpaperResponse,
} from '../../api/protocol-v2/DeviceUploadWallpaper';
export type {
  DeviceGetThemeParams,
  DeviceGetThemeResponse,
} from '../../api/protocol-v2/DeviceGetTheme';
export type {
  DeviceUploadThemeHeroIcons,
  DeviceUploadThemeParams,
  DeviceUploadThemeResponse,
} from '../../api/protocol-v2/DeviceUploadTheme';
export type {
  DeviceResetThemeParams,
  DeviceResetThemeResponse,
} from '../../api/protocol-v2/DeviceResetTheme';
export type {
  DeviceUploadNftParams,
  DeviceUploadNftResponse,
} from '../../api/protocol-v2/DeviceUploadNft';
export type {
  DeviceTimeGetParams,
  DeviceTimeGetResult,
  DeviceTimeSyncModeInput,
  DeviceTimeSyncModeName,
  DeviceTimeSyncParams,
  DeviceTimeSyncResult,
  DeviceTotpExportParams,
  DeviceTotpExportResult,
  DeviceTotpGetStatusParams,
  DeviceTotpImportParams,
  DeviceTotpImportResult,
  DeviceTotpStatusResult,
  TotpAccountImportInput,
  TotpAlgorithmInput,
  TotpAlgorithmName,
  TotpDigitsValue,
  TotpExportSecretItem,
};

// ── Shared response shapes (Protocol V2 file system) ────────────────────

export type FileInfo = {
  path: string;
  offset: number;
  total_size: number;
  data?: Uint8Array;
  data_hash?: number;
  processed_byte?: number;
  chunks?: number;
};

// ── Method signatures ─────────────────────────────────────────────────────

export type TestProtocolV2PingParams = CommonParams & {
  /** Firmware diagnostic echo payload, limited to 63 UTF-8 bytes. */
  message?: string;
};

export declare function testProtocolV2Ping(
  connectId: string,
  params?: TestProtocolV2PingParams
): Response<Success>;

export declare function deviceReboot(
  connectId: string,
  params: CommonParams & DeviceRebootParams
): Response<Success>;

export declare function deviceGetOnboardingStatus(
  connectId: string,
  params?: CommonParams
): Response<OnboardingStatus>;

export declare function deviceUploadWallpaper(
  connectId: string,
  params: CommonParams & DeviceUploadWallpaperParams
): Response<DeviceUploadWallpaperResponse>;

export declare function deviceGetTheme(
  connectId: string,
  params?: CommonParams & DeviceGetThemeParams
): Response<DeviceGetThemeResponse>;

export type { DeviceApplyThemeBundleParams, DeviceApplyThemeBundleResponse };

export declare function deviceApplyThemeBundle(
  connectId: string,
  params: CommonParams & DeviceApplyThemeBundleParams
): Response<DeviceApplyThemeBundleResponse>;

export declare function deviceUploadTheme(
  connectId: string,
  params: CommonParams & DeviceUploadThemeParams
): Response<DeviceUploadThemeResponse>;

export declare function deviceResetTheme(
  connectId: string,
  params?: CommonParams & DeviceResetThemeParams
): Response<DeviceResetThemeResponse>;

export declare function deviceUploadNft(
  connectId: string,
  params: CommonParams & DeviceUploadNftParams
): Response<DeviceUploadNftResponse>;

export declare function uploadPortfolio(
  connectId: string,
  params: UploadPortfolioParams
): Response<FileInfo & { portfolioUpdated: true }>;

export declare function deviceTotpGetStatus(
  connectId: string,
  params?: CommonParams & DeviceTotpGetStatusParams
): Response<DeviceTotpStatusResult>;

export declare function deviceTotpImport(
  connectId: string,
  params: CommonParams & DeviceTotpImportParams
): Response<DeviceTotpImportResult>;

export declare function deviceTotpExport(
  connectId: string,
  params?: CommonParams & DeviceTotpExportParams
): Response<DeviceTotpExportResult>;

export declare function deviceTimeSync(
  connectId: string,
  params?: CommonParams & DeviceTimeSyncParams
): Response<DeviceTimeSyncResult>;

export declare function deviceTimeGet(
  connectId: string,
  params?: CommonParams & DeviceTimeGetParams
): Response<DeviceTimeGetResult>;
