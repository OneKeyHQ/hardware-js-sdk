import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PRO2_THEME_HERO_ICON_FILES } from '@onekeyfe/hd-core';
import { HardwareErrorCode } from '@onekeyfe/hd-shared';

import type {
  DeviceUploadThemeHeroIcons,
  DeviceUploadThemeParams,
  Pro2ThemeColorInput,
  Pro2ThemeHeroIconKey,
  Pro2ThemePortfolioColors,
} from '@onekeyfe/hd-core';

export type UploadThemeCliOptions = {
  id?: string;
  manifest?: string;
  portfolioColors?: string;
  portfolioOtherColor?: string;
  portfolioGradient?: string;
  heroIcon?: string[];
  chunkSize?: string;
  timeout?: string;
};

type ThemeManifestFile = {
  v?: unknown;
  id?: unknown;
  portfolioColors?: unknown;
  portfolioOtherColor?: unknown;
  portfolioGradient?: unknown;
};

export function parsePositiveInt(value: string, label: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid integer for ${label}: "${value}"`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Parameter ${label} must be a positive integer.`);
  }
  return parsed;
}

function parseColorValue(value: unknown, label: string): Pro2ThemeColorInput {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') {
    throw new Error(`Parameter ${label} must be a #RRGGBB string or integer.`);
  }
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^0[xX][0-9a-fA-F]{6}$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 16);
  }
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  throw new Error(`Invalid color for ${label}: "${value}" (expected #RRGGBB or RGB888 integer)`);
}

function parseBooleanValue(value: string, label: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean for ${label}: "${value}" (expected true or false)`);
}

export function buildUploadThemeParams(opts: UploadThemeCliOptions): DeviceUploadThemeParams {
  const result: DeviceUploadThemeParams = {};

  if (opts.manifest) {
    let parsed: ThemeManifestFile;
    try {
      parsed = JSON.parse(readFileSync(resolve(opts.manifest), 'utf8')) as ThemeManifestFile;
    } catch (error) {
      throw new Error(
        `Failed to read theme manifest "${opts.manifest}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Theme manifest file must contain a JSON object.');
    }
    if (parsed.v !== undefined && parsed.v !== 1) {
      throw new Error(`Unsupported theme manifest version: ${String(parsed.v)}`);
    }
    if (parsed.id !== undefined) {
      if (typeof parsed.id !== 'string') {
        throw new Error('Theme manifest field "id" must be a string.');
      }
      result.id = parsed.id;
    }
    if (parsed.portfolioColors !== undefined) {
      if (!Array.isArray(parsed.portfolioColors) || parsed.portfolioColors.length !== 5) {
        throw new Error('Theme manifest field "portfolioColors" must contain 5 colors.');
      }
      result.portfolioColors = parsed.portfolioColors.map((color, index) =>
        parseColorValue(color, `manifest.portfolioColors[${index}]`)
      ) as Pro2ThemePortfolioColors;
    }
    if (parsed.portfolioOtherColor !== undefined) {
      result.portfolioOtherColor = parseColorValue(
        parsed.portfolioOtherColor,
        'manifest.portfolioOtherColor'
      );
    }
    if (parsed.portfolioGradient !== undefined) {
      if (typeof parsed.portfolioGradient !== 'boolean') {
        throw new Error('Theme manifest field "portfolioGradient" must be a boolean.');
      }
      result.portfolioGradient = parsed.portfolioGradient;
    }
  }

  if (opts.id !== undefined) {
    result.id = opts.id;
  }

  if (opts.portfolioColors !== undefined) {
    const items = opts.portfolioColors.split(',').map(item => item.trim());
    if (items.length !== 5) {
      throw new Error('--portfolio-colors must contain 5 comma-separated colors.');
    }
    result.portfolioColors = items.map((item, index) =>
      parseColorValue(item, `--portfolio-colors[${index}]`)
    ) as Pro2ThemePortfolioColors;
  }

  if (opts.portfolioOtherColor !== undefined) {
    result.portfolioOtherColor = parseColorValue(
      opts.portfolioOtherColor,
      '--portfolio-other-color'
    );
  }

  if (opts.portfolioGradient !== undefined) {
    result.portfolioGradient = parseBooleanValue(opts.portfolioGradient, '--portfolio-gradient');
  }

  if (opts.heroIcon && opts.heroIcon.length > 0) {
    const heroIcons: DeviceUploadThemeHeroIcons = {};
    for (const spec of opts.heroIcon) {
      const separatorIndex = spec.indexOf('=');
      if (separatorIndex <= 0 || separatorIndex === spec.length - 1) {
        throw new Error(`Invalid --hero-icon "${spec}" (expected <slot>=<jpegPath>).`);
      }
      const slot = spec.slice(0, separatorIndex).trim();
      const filePath = spec.slice(separatorIndex + 1).trim();
      if (!Object.prototype.hasOwnProperty.call(PRO2_THEME_HERO_ICON_FILES, slot)) {
        throw new Error(
          `Unknown hero icon slot "${slot}". Supported: ${Object.keys(
            PRO2_THEME_HERO_ICON_FILES
          ).join(', ')}`
        );
      }
      heroIcons[slot as Pro2ThemeHeroIconKey] = readFileSync(resolve(filePath)).toString('base64');
    }
    result.heroIcons = heroIcons;
  }

  if (opts.chunkSize !== undefined) {
    result.chunkSize = parsePositiveInt(opts.chunkSize, '--chunk-size');
  }
  if (opts.timeout !== undefined) {
    result.timeoutMs = parsePositiveInt(opts.timeout, '--timeout');
  }

  return result;
}

function createOperationTimeoutError(operationName: string, timeoutMs: number): Error {
  const error = new Error(`${operationName} timed out after ${timeoutMs}ms.`);
  (error as Error & { code?: string }).code = 'OPERATION_TIMEOUT';
  return error;
}

function isTimeoutFailure(code: unknown, message: unknown): boolean {
  if (
    code === 'OPERATION_TIMEOUT' ||
    code === 'response-timeout' ||
    code === HardwareErrorCode.BleTimeoutError ||
    code === String(HardwareErrorCode.BleTimeoutError)
  ) {
    return true;
  }
  return (
    typeof message === 'string' &&
    /\b(?:operation timed out|response timeout|connection has timed out)\b/i.test(message)
  );
}

export async function runWithCliTimeout<T>({
  sdk,
  connectId,
  timeoutMs,
  operationName,
  finalizeGraceMs,
  run,
}: {
  sdk: { cancel?: (connectId?: string) => void };
  connectId?: string;
  timeoutMs?: number;
  operationName: string;
  finalizeGraceMs?: number;
  run: (deadlineAt?: number) => Promise<T>;
}): Promise<T> {
  const deadlineAt = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  const pending = run(deadlineAt);
  if (timeoutMs === undefined) {
    return pending;
  }

  // Observe late rejections if the overall CLI timeout resolves the race first.
  pending.catch(() => undefined);

  // Allow Core's shared deadline handler to finalize a confirmed settings write
  // (returning themePath: null when only post-confirm readback timed out) before
  // CLI cancels the SDK call.
  const graceMs = finalizeGraceMs ?? Math.min(250, Math.max(20, Math.floor(timeoutMs * 0.1)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          sdk.cancel?.(connectId);
        } catch {
          // Best-effort SDK cancellation once the CLI operation deadline elapses.
        }
        reject(createOperationTimeoutError(operationName, timeoutMs));
      }, timeoutMs + graceMs);
    });
    const result = await Promise.race([pending, deadline]);
    const budgetExhausted = deadlineAt !== undefined && Date.now() >= deadlineAt - 5;
    if (
      budgetExhausted &&
      result &&
      typeof result === 'object' &&
      (result as { success?: unknown }).success === false
    ) {
      const { payload } = result as { payload?: { code?: unknown; error?: unknown } };
      if (isTimeoutFailure(payload?.code, payload?.error)) {
        throw createOperationTimeoutError(operationName, timeoutMs);
      }
    }
    return result;
  } catch (error) {
    const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown } | null;
    const budgetExhausted = deadlineAt !== undefined && Date.now() >= deadlineAt - 5;
    if (
      budgetExhausted &&
      candidate?.code !== 'OPERATION_TIMEOUT' &&
      isTimeoutFailure(candidate?.errorCode ?? candidate?.code, candidate?.message)
    ) {
      throw createOperationTimeoutError(operationName, timeoutMs);
    }
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
