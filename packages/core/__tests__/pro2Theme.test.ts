import { encodeUtf8 } from '../src/utils/pro2HostAssetPackage';
import {
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_FILE_SIZE,
  PRO2_THEME_HERO_ICON_HEIGHT,
  PRO2_THEME_HERO_ICON_STRIDE,
  PRO2_THEME_HERO_ICON_WIDTH,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_MANIFEST_NAME,
  PRO2_THEME_PACKAGE_PATH,
  buildPro2ThemeManifest,
  buildPro2ThemePackageFromEncodedIcons,
  encodePro2ThemeHeroIcon,
  parsePro2ThemeColor,
  parsePro2ThemeManifest,
} from '../src/utils/pro2Theme';

function createSolidRgba(width: number, height: number, r = 0x10, g = 0x20, b = 0x30, a = 0x80) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
  return rgba;
}

function readOkarEntryNames(pkg: Uint8Array): {
  names: string[];
  originalSizes: number[];
  headerMagic: string;
  resourceType: string;
} {
  const headerSize = 0x5f90;
  const view = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength);
  const decoder = new TextDecoder();
  const headerMagic = decoder.decode(pkg.subarray(0, 4));
  const resourceType = decoder.decode(pkg.subarray(8, 12));
  const archiveMagic = decoder.decode(pkg.subarray(headerSize, headerSize + 4));
  expect(archiveMagic).toBe('OKAR');
  const count = view.getUint16(headerSize + 8, true);
  const names: string[] = [];
  const originalSizes: number[] = [];

  for (let index = 0; index < count; index += 1) {
    const entryOffset = headerSize + 42 + index * 296;
    const nameLen = pkg[entryOffset];
    names.push(decoder.decode(pkg.subarray(entryOffset + 1, entryOffset + 1 + nameLen)));
    originalSizes.push(view.getUint32(entryOffset + 0x104, true));
  }

  return { names, originalSizes, headerMagic, resourceType };
}

describe('pro2Theme utilities', () => {
  test('parses RGB888 integer and #RRGGBB color inputs and rejects invalid colors', () => {
    expect(parsePro2ThemeColor(0x00ff7f, 'c')).toBe(0x00ff7f);
    expect(parsePro2ThemeColor(0, 'c')).toBe(0);
    expect(parsePro2ThemeColor(0xffffff, 'c')).toBe(0xffffff);
    expect(parsePro2ThemeColor('#1a2b3c', 'c')).toBe(0x1a2b3c);
    expect(parsePro2ThemeColor('#ABCDEF', 'c')).toBe(0xabcdef);

    for (const bad of [-1, 0x1000000, 1.5, NaN, '#fff', '#12345678', '123456', null, true]) {
      expect(() => parsePro2ThemeColor(bad, 'color')).toThrow();
    }
  });

  test('encodes 255x255 hero icons as uncompressed LVGL v9 RGB565 without an alpha plane', () => {
    const encoded = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    expect(encoded.byteLength).toBe(PRO2_THEME_HERO_ICON_FILE_SIZE);
    expect(encoded[0]).toBe(0x19);
    // eslint-disable-next-line no-bitwise
    expect(encoded[1] & 0x1f).toBe(0x12);
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint16(2, true)).toBe(0);
    expect(view.getUint16(4, true)).toBe(PRO2_THEME_HERO_ICON_WIDTH);
    expect(view.getUint16(6, true)).toBe(PRO2_THEME_HERO_ICON_HEIGHT);
    expect(view.getUint16(8, true)).toBe(PRO2_THEME_HERO_ICON_STRIDE);
  });

  test('serializes theme.json matching firmware v1 schema and enforces 2048-byte limit', () => {
    const result = buildPro2ThemeManifest({
      id: 'cyber-green',
      portfolioColors: ['#ff0000', 0x00ff00, '#0000ff', '#ffff00', 0xff00ff],
      portfolioOtherColor: '#8899aa',
      portfolioGradient: false,
    });

    expect(result.hasPortfolioOverride).toBe(true);
    expect(result.hasManifestData).toBe(true);
    expect(result.manifest).toEqual({
      v: 1,
      id: 'cyber-green',
      portfolioColors: [0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff],
      portfolioOtherColor: 0x8899aa,
      portfolioGradient: false,
    });
    expect(JSON.parse(new TextDecoder().decode(result.bytes))).toEqual(result.manifest);

    expect(() =>
      buildPro2ThemeManifest({
        id: 'x'.repeat(PRO2_THEME_MANIFEST_MAX_SIZE),
        portfolioGradient: true,
      })
    ).toThrow('exceeds the firmware 2048-byte limit');
  });

  test('builds deterministic OKPP/OKAR theme packages and rejects empty or id-only themes', () => {
    expect(PRO2_THEME_PACKAGE_PATH).toBe('vol1:/theme/theme.okpkg');
    expect(() => buildPro2ThemePackageFromEncodedIcons({})).toThrow(
      'at least one hero icon or portfolio style override'
    );
    expect(() => buildPro2ThemePackageFromEncodedIcons({ id: 'only-id' })).toThrow(
      'at least one hero icon or portfolio style override'
    );

    const icon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    const { packageData, entries, manifest } = buildPro2ThemePackageFromEncodedIcons({
      id: 'neon',
      portfolioGradient: true,
      heroIcons: {
        tips: icon,
        securityKeys: icon,
        nftGallery: icon,
      },
    });

    expect(entries).toEqual([
      PRO2_THEME_MANIFEST_NAME,
      PRO2_THEME_HERO_ICON_FILES.securityKeys,
      PRO2_THEME_HERO_ICON_FILES.nftGallery,
      PRO2_THEME_HERO_ICON_FILES.tips,
    ]);
    expect(manifest).toEqual({ v: 1, id: 'neon', portfolioGradient: true });

    const parsed = readOkarEntryNames(packageData);
    expect(parsed.headerMagic).toBe('OKPP');
    expect(parsed.resourceType).toBe('RESC');
    expect(parsed.names).toEqual(entries);
    expect(parsed.originalSizes.slice(1)).toEqual([
      PRO2_THEME_HERO_ICON_FILE_SIZE,
      PRO2_THEME_HERO_ICON_FILE_SIZE,
      PRO2_THEME_HERO_ICON_FILE_SIZE,
    ]);
  });

  test('rejects invalid hero icon keys, binary lengths, and headers', () => {
    expect(() =>
      buildPro2ThemePackageFromEncodedIcons({
        heroIcons: { unknownKey: new Uint8Array(PRO2_THEME_HERO_ICON_FILE_SIZE) } as any,
      })
    ).toThrow('is not a supported theme hero icon');

    expect(() =>
      buildPro2ThemePackageFromEncodedIcons({
        heroIcons: { scan: new Uint8Array(16) },
      })
    ).toThrow(`${PRO2_THEME_HERO_ICON_FILE_SIZE} bytes`);

    const badHeaderIcon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    badHeaderIcon[1] = 0x14; // RGB565A8 instead of RGB565
    expect(() =>
      buildPro2ThemePackageFromEncodedIcons({
        heroIcons: { scan: badHeaderIcon },
      })
    ).toThrow('RGB565');
  });

  test('builds palette-only and hero-icon theme packages without global TextEncoder', () => {
    const icon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    const expectedPalette = buildPro2ThemePackageFromEncodedIcons({
      id: 'cyber-green',
      portfolioColors: ['#10b981', '#3b82f6', '#f59e0b', '#ec4899', '#8b5cf6'],
      portfolioOtherColor: '#64748b',
      portfolioGradient: true,
    });
    const expectedWithIcon = buildPro2ThemePackageFromEncodedIcons({
      id: 'softies-αβ',
      portfolioGradient: false,
      heroIcons: { scan: icon },
    });

    const originalTextEncoder = globalThis.TextEncoder;
    Object.defineProperty(globalThis, 'TextEncoder', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(
        buildPro2ThemePackageFromEncodedIcons({
          id: 'cyber-green',
          portfolioColors: ['#10b981', '#3b82f6', '#f59e0b', '#ec4899', '#8b5cf6'],
          portfolioOtherColor: '#64748b',
          portfolioGradient: true,
        })
      ).toEqual(expectedPalette);

      expect(
        buildPro2ThemePackageFromEncodedIcons({
          id: 'softies-αβ',
          portfolioGradient: false,
          heroIcons: { scan: icon },
        })
      ).toEqual(expectedWithIcon);
    } finally {
      Object.defineProperty(globalThis, 'TextEncoder', {
        value: originalTextEncoder,
        configurable: true,
        writable: true,
      });
    }
  });

  test('parses theme.json manifests cleanly with and without global TextDecoder', () => {
    const manifestJson = JSON.stringify({
      v: 1,
      id: 'softies-主题🎨',
      portfolioColors: [0xff0000, '#00ff00', 0x0000ff, 0xabcdef, 0x123456],
      portfolioOtherColor: '#64748b',
      portfolioGradient: true,
      extraIgnoredField: 'kept-compatible',
    });
    const manifestBytes = encodeUtf8(`\ufeff${manifestJson}`);

    const expected = {
      v: 1,
      id: 'softies-主题🎨',
      portfolioColors: [0xff0000, 0x00ff00, 0x0000ff, 0xabcdef, 0x123456],
      portfolioOtherColor: 0x64748b,
      portfolioGradient: true,
    };

    expect(parsePro2ThemeManifest(manifestBytes)).toEqual(expected);
    expect(parsePro2ThemeManifest('not json')).toBeNull();
    expect(parsePro2ThemeManifest(JSON.stringify({ v: 2, id: 'future' }))).toBeNull();
    expect(
      parsePro2ThemeManifest(JSON.stringify({ v: 1, portfolioColors: ['#112233'] }))
    ).toBeNull();
    expect(parsePro2ThemeManifest(JSON.stringify({ v: 1, portfolioGradient: 'yes' }))).toBeNull();

    const originalTextDecoder = globalThis.TextDecoder;
    Object.defineProperty(globalThis, 'TextDecoder', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(parsePro2ThemeManifest(manifestBytes)).toEqual(expected);
    } finally {
      Object.defineProperty(globalThis, 'TextDecoder', {
        value: originalTextDecoder,
        configurable: true,
        writable: true,
      });
    }
  });
});
