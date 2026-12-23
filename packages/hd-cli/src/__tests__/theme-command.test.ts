import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { program } from '../cli';
import { buildUploadThemeParams, parsePositiveInt } from '../themeCommand';

describe('upload-theme and reset-theme CLI commands', () => {
  test('registers upload-theme and reset-theme commands on CLI program', () => {
    const uploadTheme = program.commands.find(item => item.name() === 'upload-theme');
    expect(uploadTheme).toBeDefined();
    expect(uploadTheme?.description()).toBe('Upload and activate a Pro2 custom homescreen theme');
    expect(uploadTheme?.options.some(option => option.long === '--manifest')).toBe(true);
    expect(uploadTheme?.options.some(option => option.long === '--hero-icon')).toBe(true);
    expect(uploadTheme?.options.some(option => option.long === '--portfolio-colors')).toBe(true);
    expect(uploadTheme?.options.some(option => option.long === '--portfolio-gradient')).toBe(true);

    const resetTheme = program.commands.find(item => item.name() === 'reset-theme');
    expect(resetTheme).toBeDefined();
    expect(resetTheme?.description()).toBe('Reset a Pro2 custom homescreen theme to defaults');
    expect(resetTheme?.options.some(option => option.long === '--timeout')).toBe(true);
  });

  test('parses manifest files, inline flags, and repeatable hero icons cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hd-cli-theme-test-'));
    try {
      const manifestPath = join(dir, 'theme.json');
      const iconPath = join(dir, 'scan.jpg');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          v: 1,
          id: 'from-file',
          portfolioColors: ['#111111', '#222222', '#333333', '#444444', '#555555'],
          portfolioOtherColor: '#666666',
          portfolioGradient: true,
        })
      );
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      writeFileSync(iconPath, fakeJpeg);

      const params = buildUploadThemeParams({
        manifest: manifestPath,
        id: 'override-id',
        portfolioOtherColor: '0xabcdef',
        portfolioGradient: 'false',
        heroIcon: [`scan=${iconPath}`],
        chunkSize: '1800',
        timeout: '45000',
      });

      expect(params).toEqual({
        id: 'override-id',
        portfolioColors: ['#111111', '#222222', '#333333', '#444444', '#555555'],
        portfolioOtherColor: 0xabcdef,
        portfolioGradient: false,
        heroIcons: { scan: fakeJpeg.toString('base64') },
        chunkSize: 1800,
        timeoutMs: 45_000,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects malformed colors, booleans, hero-icon slots, and timeouts', () => {
    expect(() => buildUploadThemeParams({ portfolioColors: '#111111,#222222' })).toThrow(
      '--portfolio-colors must contain 5 comma-separated colors'
    );
    expect(() => buildUploadThemeParams({ portfolioGradient: 'yes' })).toThrow('Invalid boolean');
    expect(() => buildUploadThemeParams({ heroIcon: ['invalid=path.jpg'] })).toThrow(
      'Unknown hero icon slot'
    );
    expect(() => buildUploadThemeParams({ heroIcon: ['scan'] })).toThrow('Invalid --hero-icon');
    expect(() => parsePositiveInt('0', '--timeout')).toThrow('positive integer');
  });
});
