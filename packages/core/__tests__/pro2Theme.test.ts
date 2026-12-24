import { encodeUtf8, readPro2ThemeManifestEntry } from '../src/utils/pro2HostAssetPackage';
import {
  PRO2_THEME_HERO_ICON_FILES,
  PRO2_THEME_HERO_ICON_FILE_SIZE,
  PRO2_THEME_HERO_ICON_HEIGHT,
  PRO2_THEME_HERO_ICON_STRIDE,
  PRO2_THEME_HERO_ICON_WIDTH,
  PRO2_THEME_MANIFEST_MAX_SIZE,
  PRO2_THEME_MANIFEST_NAME,
  buildPro2ThemeManifest,
  buildPro2ThemePackageFromEncodedIcons,
  encodePro2ThemeHeroIcon,
  getPro2ThemePackagePath,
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
  const metadata = {
    guid: '12345678-1234-4234-8234-123456789abc',
    name: 'Softies',
    version: '1.0',
  };

  test('allows only canonical lowercase theme GUIDs in package paths', () => {
    expect(getPro2ThemePackagePath(metadata.guid)).toBe(`vol1:/theme/theme_${metadata.guid}.okpkg`);
    for (const guid of [
      '',
      metadata.guid.toUpperCase(),
      'vol1:/theme',
      '../theme',
      metadata.guid.slice(1),
    ]) {
      expect(() => getPro2ThemePackagePath(guid)).toThrow('lowercase UUID');
    }
  });

  test('encodes 255x255 hero icons as uncompressed LVGL v9 RGB565 without an alpha plane', () => {
    const encoded = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    expect(encoded.byteLength).toBe(PRO2_THEME_HERO_ICON_FILE_SIZE);
    expect(encoded[0]).toBe(0x19);
    expect(encoded[1]).toBe(0x12);
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint16(2, true)).toBe(0);
    expect(view.getUint16(4, true)).toBe(PRO2_THEME_HERO_ICON_WIDTH);
    expect(view.getUint16(6, true)).toBe(PRO2_THEME_HERO_ICON_HEIGHT);
    expect(view.getUint16(8, true)).toBe(PRO2_THEME_HERO_ICON_STRIDE);
  });

  test('serializes mandatory metadata and enforces the firmware UTF-8 limits', () => {
    const { bytes, manifest } = buildPro2ThemeManifest({ ...metadata, portfolioGradient: false });
    expect(manifest).toEqual({ ...metadata, files: [], options: { portfolio_gradient: false } });
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(manifest);
    expect(() => buildPro2ThemeManifest({ ...metadata, name: '界'.repeat(22) })).toThrow('64');
    expect(() => buildPro2ThemeManifest({ ...metadata, version: 'v'.repeat(17) })).toThrow('16');
    expect(() => buildPro2ThemeManifest({ ...metadata, name: 'bad\0name' })).toThrow('non-empty');
    expect(PRO2_THEME_MANIFEST_MAX_SIZE).toBe(4096);
    expect(() =>
      buildPro2ThemeManifest(
        metadata,
        Array.from({ length: 40 }, (_, i) => 'x'.repeat(110) + String(i))
      )
    ).toThrow('4096-byte');
  });

  test('builds deterministic OKPP/OKAR packages with a matching file list', async () => {
    expect(() => buildPro2ThemePackageFromEncodedIcons(metadata)).toThrow('at least one hero icon');
    const icon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    const { packageData, entries, manifest } = buildPro2ThemePackageFromEncodedIcons({
      ...metadata,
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
    expect(manifest).toEqual({
      ...metadata,
      options: { portfolio_gradient: true },
      files: entries.slice(1),
    });
    expect(entries[1]).toBe('hero_icons/hero_icon_security_keys.bin');
    const read = (offset: number, length: number) =>
      Promise.resolve(packageData.slice(offset, offset + length));
    const readManifest = () =>
      readPro2ThemeManifestEntry(read, packageData.length, PRO2_THEME_MANIFEST_MAX_SIZE);
    const bytes = await readManifest();
    expect(bytes && parsePro2ThemeManifest(bytes)).toEqual(manifest);
    const view = new DataView(packageData.buffer);
    const dataOffset = 0x5f90 + view.getUint32(0x5f90 + 42 + 0x100, true);
    packageData[dataOffset + 12] += 1;
    await expect(readManifest()).resolves.toBeNull();
    view.setUint32(0x5f90 + 42 + 0x100, 0xffffffff, true);
    await expect(readManifest()).resolves.toBeNull();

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
        ...metadata,
        heroIcons: { unknownKey: new Uint8Array(PRO2_THEME_HERO_ICON_FILE_SIZE) } as any,
      })
    ).toThrow('is not a supported theme hero icon');

    expect(() =>
      buildPro2ThemePackageFromEncodedIcons({
        ...metadata,
        heroIcons: { scan: new Uint8Array(16) },
      })
    ).toThrow(`${PRO2_THEME_HERO_ICON_FILE_SIZE} bytes`);

    const badHeaderIcon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    for (const [offset, value] of [
      [1, 0x14],
      [1, 0x32],
      [10, 1],
    ]) {
      const icon = badHeaderIcon.slice();
      icon[offset] = value;
      expect(() =>
        buildPro2ThemePackageFromEncodedIcons({
          ...metadata,
          heroIcons: { scan: icon },
        })
      ).toThrow('RGB565');
    }
  });

  test('builds gradient-only and hero-icon theme packages without global TextEncoder', () => {
    const icon = encodePro2ThemeHeroIcon(
      createSolidRgba(PRO2_THEME_HERO_ICON_WIDTH, PRO2_THEME_HERO_ICON_HEIGHT)
    );
    const expectedGradient = buildPro2ThemePackageFromEncodedIcons({
      ...metadata,
      portfolioGradient: true,
    });
    const expectedWithIcon = buildPro2ThemePackageFromEncodedIcons({
      ...metadata,
      name: 'softies-αβ',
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
          ...metadata,
          portfolioGradient: true,
        })
      ).toEqual(expectedGradient);

      expect(
        buildPro2ThemePackageFromEncodedIcons({
          ...metadata,
          name: 'softies-αβ',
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
    const expected = {
      ...metadata,
      name: 'softies-主题🎨',
      files: [],
      options: { portfolio_gradient: true },
    };
    const manifestBytes = encodeUtf8(`\ufeff${JSON.stringify(expected)}`);
    expect(parsePro2ThemeManifest(manifestBytes)).toEqual(expected);
    expect(parsePro2ThemeManifest('not json')).toBeNull();
    expect(parsePro2ThemeManifest(JSON.stringify(metadata))).toBeNull();
    expect(parsePro2ThemeManifest(JSON.stringify({ ...expected, guid: 'wrong' }))).toBeNull();
    expect(
      parsePro2ThemeManifest(
        JSON.stringify({ ...expected, options: { portfolio_gradient: 'yes' } })
      )
    ).toBeNull();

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
