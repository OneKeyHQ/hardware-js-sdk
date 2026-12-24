import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HardwareErrorCode } from '@onekeyfe/hd-shared';

import { program } from '../cli';
import { buildUploadThemeParams, parsePositiveInt, runWithCliTimeout } from '../themeCommand';

const metadata = { guid: '12345678-1234-4234-8234-123456789abc', name: 'Softies', version: '1.0' };

describe('upload-theme and reset-theme CLI commands', () => {
  test('registers upload-theme and reset-theme commands on CLI program', () => {
    const uploadTheme = program.commands.find(item => item.name() === 'upload-theme');
    expect(uploadTheme).toBeDefined();
    expect(uploadTheme?.description()).toBe('Upload and activate a Pro2 custom homescreen theme');
    expect(uploadTheme?.options.some(option => option.long === '--manifest')).toBe(true);
    expect(uploadTheme?.options.some(option => option.long === '--hero-icon')).toBe(true);
    for (const flag of ['--guid', '--name', '--theme-version']) {
      expect(uploadTheme?.options.some(option => option.long === flag)).toBe(true);
    }
    expect(uploadTheme?.options.some(option => option.long === '--portfolio-gradient')).toBe(true);

    const resetTheme = program.commands.find(item => item.name() === 'reset-theme');
    expect(resetTheme).toBeDefined();
    expect(resetTheme?.description()).toBe('Reset a Pro2 custom homescreen theme to defaults');
    expect(resetTheme?.options.some(option => option.long === '--timeout')).toBe(true);

    const getTheme = program.commands.find(item => item.name() === 'get-theme');
    expect(getTheme).toBeDefined();
    expect(getTheme?.description()).toBe(
      'Read the active Pro2 homescreen theme metadata from device storage'
    );
    expect(getTheme?.options.some(option => option.long === '--no-unlock')).toBe(true);
    expect(getTheme?.options.some(option => option.long === '--timeout')).toBe(true);
  });

  test('parses manifest files, inline flags, and repeatable hero icons cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hd-cli-theme-test-'));
    try {
      const manifestPath = join(dir, 'theme.json');
      const iconPath = join(dir, 'scan.jpg');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...metadata,
          files: ['hero_icons/hero_icon_scan.bin'],
          options: { portfolio_gradient: true },
        })
      );
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      writeFileSync(iconPath, fakeJpeg);

      const params = buildUploadThemeParams({
        manifest: manifestPath,
        name: 'override-name',
        portfolioGradient: 'false',
        heroIcon: [`scan=${iconPath}`],
        chunkSize: '1800',
        timeout: '45000',
      });

      expect(params).toEqual({
        ...metadata,
        name: 'override-name',
        portfolioGradient: false,
        heroIcons: { scan: fakeJpeg.toString('base64') },
        chunkSize: 1800,
        timeoutMs: 45_000,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects missing metadata, malformed booleans, hero-icon slots, and timeouts', () => {
    expect(() => buildUploadThemeParams({})).toThrow('--guid');
    const flags = { guid: metadata.guid, name: metadata.name, themeVersion: metadata.version };
    expect(() => buildUploadThemeParams({ ...flags, portfolioGradient: 'yes' })).toThrow(
      'Invalid boolean'
    );
    expect(() => buildUploadThemeParams({ ...flags, heroIcon: ['invalid=path.jpg'] })).toThrow(
      'Unknown hero icon slot'
    );
    expect(() => buildUploadThemeParams({ ...flags, heroIcon: ['scan'] })).toThrow(
      'Invalid --hero-icon'
    );
    expect(() => parsePositiveInt('0', '--timeout')).toThrow('positive integer');
  });

  test('enforces single overall --timeout deadline across unlock, upload, confirm, and readback', async () => {
    const cancel = jest.fn();
    const err = await runWithCliTimeout({
      sdk: { cancel },
      connectId: 'PRO2-123',
      timeoutMs: 40,
      operationName: 'upload-theme',
      run: () =>
        new Promise(() => {
          // Simulate unlock / confirmation / readback exceeding overall CLI deadline.
        }),
    }).catch(e => e);

    expect(cancel).toHaveBeenCalledWith('PRO2-123');
    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBe('OPERATION_TIMEOUT');
    expect((err as Error).message).toContain('40ms');

    await expect(
      runWithCliTimeout({
        sdk: { cancel },
        connectId: 'PRO2-123',
        timeoutMs: 500,
        operationName: 'reset-theme',
        run: () => Promise.resolve('ok'),
      })
    ).resolves.toBe('ok');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('shares deadlineAt and preserves confirmed upload-theme and reset-theme when readback times out', async () => {
    for (const op of ['upload-theme', 'reset-theme'] as const) {
      const cancel = jest.fn();
      const observed: { deadlineAt?: number } = {};
      const result = await runWithCliTimeout({
        sdk: { cancel },
        connectId: 'PRO2-SHARED',
        timeoutMs: 80,
        finalizeGraceMs: 40,
        operationName: op,
        run: async deadlineAt => {
          observed.deadlineAt = deadlineAt;
          // Delayed unlock (30ms) + confirmation (30ms) leaves 20ms for readback.
          await new Promise(resolve => {
            setTimeout(resolve, 60);
          });
          // Simulate slow post-confirmation readback capped cleanly at shared deadlineAt.
          const remaining = Math.max(0, Number(deadlineAt) - Date.now());
          await new Promise(resolve => {
            setTimeout(resolve, remaining);
          });
          return { themeGuid: null, message: `${op}-confirmed` };
        },
      });

      expect(typeof observed.deadlineAt).toBe('number');
      expect(result).toEqual({ themeGuid: null, message: `${op}-confirmed` });
      expect(cancel).not.toHaveBeenCalled();
    }
  });

  test('normalizes SDK timeout payloads returned during finalize grace period to OPERATION_TIMEOUT', async () => {
    for (const payload of [
      { code: HardwareErrorCode.BleTimeoutError, error: 'Operation timed out.' },
      { code: 'response-timeout', error: 'Protocol V2 response timeout after 80ms' },
    ]) {
      const cancel = jest.fn();
      const err = await runWithCliTimeout({
        sdk: { cancel },
        connectId: 'PRO2-PIN-TIMEOUT',
        timeoutMs: 60,
        finalizeGraceMs: 80,
        operationName: 'get-theme',
        run: async () => {
          await new Promise(resolve => {
            setTimeout(resolve, 75);
          });
          return { success: false, payload };
        },
      }).catch(e => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error & { code?: string }).code).toBe('OPERATION_TIMEOUT');
      expect(cancel).not.toHaveBeenCalled();
    }
  });

  test('preserves inner SDK timeout failures that occur before --timeout expires', async () => {
    const cancel = jest.fn();
    const innerResponse = {
      success: false,
      payload: { code: HardwareErrorCode.BleTimeoutError, error: 'DeviceInfoGet timed out' },
    };
    const res = await runWithCliTimeout({
      sdk: { cancel },
      connectId: 'PRO2-INIT-TIMEOUT',
      timeoutMs: 1_000,
      operationName: 'get-theme',
      run: async () => {
        await new Promise(resolve => {
          setTimeout(resolve, 10);
        });
        return innerResponse;
      },
    });
    expect(res).toBe(innerResponse);

    const innerError = Object.assign(
      new Error('Protocol V2 response timeout after 50ms for ProtocolInfoRequest'),
      { code: 'response-timeout' }
    );
    await expect(
      runWithCliTimeout({
        sdk: { cancel },
        connectId: 'PRO2-INIT-THROW',
        timeoutMs: 1_000,
        operationName: 'get-theme',
        run: () => Promise.reject(innerError),
      })
    ).rejects.toBe(innerError);
    expect(cancel).not.toHaveBeenCalled();
  });
});
