import { EDeviceType, EFirmwareType } from '@onekeyfe/hd-shared';

import {
  buildFirmwareUpdatePlan,
  buildProtocolV2FirmwareUpdatePlan,
  validateProtocolV2FirmwareUpdateTargets,
} from '../../src/api/firmware/FirmwareUpdatePlan';
import {
  assertFirmwareUpdatePreparedPlanDeviceIdentity,
  prepareFirmwareUpdatePlan,
} from '../../src/api/firmware/FirmwareUpdatePreparedPlan';

import type { Features } from '../../src/types';

const createFeatures = ({
  deviceType,
  firmwareVersion = '1.0.0',
  bootloaderVersion = '1.0.0',
}: {
  deviceType: EDeviceType;
  firmwareVersion?: string;
  bootloaderVersion?: string;
}) =>
  ({
    deviceType,
    serialNo: `${deviceType}-device-id`,
    firmwareVersion,
    bootloaderVersion,
  } as Features);

const noUpdate = {
  status: 'valid',
  release: undefined,
};

const expectFirmwarePlanInvalid = (build: () => unknown, expectedMessage?: string) => {
  let thrown: unknown;
  try {
    build();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({
    params: {
      firmwareUpdateCode: 'FirmwarePlanInvalid',
    },
  });
  if (expectedMessage) {
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(expectedMessage);
  }
};

type BuildPlanInput = Parameters<typeof buildFirmwareUpdatePlan>[0];

const createLegacyForceInput = (
  forceUpdateTargets: unknown,
  release: Record<string, unknown> = {
    url: 'https://firmware.onekey.so/pro/firmware.bin',
    version: [4, 21, 0],
    expectedSize: 1024,
    fingerprint: '1'.repeat(64),
  }
): BuildPlanInput => ({
  features: createFeatures({
    deviceType: EDeviceType.Pro,
    firmwareVersion: '4.21.0',
    bootloaderVersion: '2.8.4',
  }),
  firmwareType: EFirmwareType.Universal,
  platform: 'desktop',
  firmware: { status: 'valid', release },
  ble: noUpdate,
  bootloader: noUpdate,
  forceUpdateTargets: forceUpdateTargets as BuildPlanInput['forceUpdateTargets'],
});

const createProtocolV2ForceInput = (
  forceUpdateTargets: unknown,
  release: Record<string, unknown>
): BuildPlanInput => ({
  features: createFeatures({
    deviceType: EDeviceType.Pro2,
    firmwareVersion: '1.0.0',
    bootloaderVersion: '1.0.0',
  }),
  firmwareType: EFirmwareType.Universal,
  platform: 'desktop',
  firmware: { status: 'valid', release },
  ble: noUpdate,
  bootloader: noUpdate,
  forceUpdateTargets: forceUpdateTargets as BuildPlanInput['forceUpdateTargets'],
});

describe('validateProtocolV2FirmwareUpdateTargets', () => {
  test('normalizes the deprecated boot_resources alias to resource', () => {
    expect(validateProtocolV2FirmwareUpdateTargets(['boot_resources'])).toEqual(['resource']);
  });

  test('rejects duplicate semantic targets after alias normalization', () => {
    expectFirmwarePlanInvalid(() =>
      validateProtocolV2FirmwareUpdateTargets(['boot_resources', 'resource'])
    );
  });
});

describe('buildFirmwareUpdatePlan', () => {
  test('selects all legacy artifacts before execution and chooses the desktop full resource', () => {
    const plan = buildFirmwareUpdatePlan({
      features: createFeatures({
        deviceType: EDeviceType.Classic1s,
        firmwareVersion: '1.0.0',
      }),
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'outdated',
        release: {
          url: 'https://firmware.onekey.so/classic/firmware.bin',
          expectedSize: 1024,
          fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
          version: [3, 0, 0],
          resource: 'https://firmware.onekey.so/classic/resource.zip',
          fullResource: 'https://firmware.onekey.so/classic/full-resource.zip',
          fullResourceExpectedSize: 4096,
          fullResourceFingerprint:
            '2222222222222222222222222222222222222222222222222222222222222222',
          fullResourceRange: ['2.0.0', '3.0.0'],
        },
      },
      ble: {
        status: 'outdated',
        release: {
          webUpdate: 'https://firmware.onekey.so/classic/ble.bin',
          expectedSize: 512,
          fingerprintWeb: '3333333333333333333333333333333333333333333333333333333333333333',
        },
      },
      bootloader: {
        status: 'outdated',
        shouldUpdate: true,
        release: {
          bootloaderResource: 'https://firmware.onekey.so/classic/bootloader.bin',
          bootloaderExpectedSize: 768,
          bootloaderFingerprint: '4444444444444444444444444444444444444444444444444444444444444444',
          bootloaderVersion: [2, 0, 0],
        },
      },
    });

    expect(plan.executor).toBe('v2');
    expect(plan.artifacts).toEqual([
      expect.objectContaining({
        artifactId: 'bootloader',
        role: 'bootloader',
        expectedSize: 768,
        targetVersion: '2.0.0',
      }),
      expect.objectContaining({
        artifactId: 'firmware',
        role: 'firmware',
        expectedSize: 1024,
        targetVersion: '3.0.0',
      }),
      expect.objectContaining({
        artifactId: 'resource',
        role: 'resource',
        url: 'https://firmware.onekey.so/classic/full-resource.zip',
        expectedSize: 4096,
      }),
      expect.objectContaining({
        artifactId: 'ble',
        role: 'ble',
        expectedSize: 512,
      }),
    ]);
    expect(plan.targetsToUpdate).toEqual(['bootloader', 'firmware', 'resource', 'ble']);
  });

  test('selects V3 for Pro with bootloader 2.8 or newer', () => {
    const plan = buildFirmwareUpdatePlan({
      features: createFeatures({
        deviceType: EDeviceType.Pro,
        bootloaderVersion: '2.8.0',
      }),
      firmwareType: EFirmwareType.BitcoinOnly,
      platform: 'native',
      firmware: {
        status: 'outdated',
        release: {
          url: 'https://firmware.onekey.so/pro/firmware.bin',
          version: [4, 0, 0],
          expectedSize: 1024,
          fingerprint: '1'.repeat(64),
        },
      },
      ble: noUpdate,
      bootloader: noUpdate,
    });

    expect(plan.executor).toBe('v3');
    expect(plan.firmwareType).toBe(EFirmwareType.BitcoinOnly);
    expect(plan.platform).toBe('native');
  });

  test('includes same-version legacy artifacts selected by the host', () => {
    const plan = buildFirmwareUpdatePlan({
      features: createFeatures({
        deviceType: EDeviceType.Pro,
        firmwareVersion: '4.21.0',
        bootloaderVersion: '2.8.4',
      }),
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'valid',
        release: {
          url: 'https://firmware.onekey.so/pro/firmware.bin',
          version: [4, 21, 0],
          expectedSize: 1024,
          fingerprint: '1'.repeat(64),
          resource: 'https://firmware.onekey.so/pro/resource.zip',
          resourceExpectedSize: 4096,
          resourceFingerprint: '1'.repeat(64),
        },
      },
      ble: {
        status: 'valid',
        release: {
          webUpdate: 'https://firmware.onekey.so/pro/ble.bin',
          version: [2, 3, 7],
          expectedSize: 512,
          fingerprintWeb: '2'.repeat(64),
        },
      },
      bootloader: {
        status: 'valid',
        release: {
          bootloaderResource: 'https://firmware.onekey.so/pro/bootloader.bin',
          bootloaderVersion: [2, 8, 4],
          bootloaderExpectedSize: 768,
          bootloaderFingerprint: '3'.repeat(64),
        },
      },
      forceUpdateTargets: ['firmware', 'resource', 'ble', 'bootloader'],
    });

    expect(plan.executor).toBe('v3');
    expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual([
      'bootloader',
      'firmware',
      'resource',
      'ble',
    ]);
    expect(plan.targetsToUpdate).toEqual(['bootloader', 'firmware', 'resource', 'ble']);
  });

  test('does not include a same-version resource unless the host selects it', () => {
    const plan = buildFirmwareUpdatePlan({
      features: createFeatures({
        deviceType: EDeviceType.Pro,
        firmwareVersion: '4.21.0',
        bootloaderVersion: '2.8.4',
      }),
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'valid',
        release: {
          url: 'https://firmware.onekey.so/pro/firmware.bin',
          version: [4, 21, 0],
          expectedSize: 1024,
          fingerprint: '1'.repeat(64),
          resource: 'https://firmware.onekey.so/pro/resource.zip',
        },
      },
      ble: noUpdate,
      bootloader: noUpdate,
      forceUpdateTargets: ['firmware'],
    });

    expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual(['firmware']);
    expect(plan.targetsToUpdate).toEqual(['firmware']);
  });

  test('does not approve an unexecutable V2 resource during bootloader recovery', () => {
    const features = createFeatures({ deviceType: EDeviceType.Classic1s });
    features.bootloaderMode = true;
    const plan = buildFirmwareUpdatePlan({
      features,
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'none',
        release: {
          url: 'https://firmware.onekey.so/classic/firmware.bin',
          expectedSize: 1024,
          fingerprint: '1'.repeat(64),
          resource: 'https://firmware.onekey.so/classic/resource.zip',
          resourceExpectedSize: 4096,
          resourceFingerprint: '2'.repeat(64),
        },
      },
      ble: noUpdate,
      bootloader: noUpdate,
    });

    expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual(['firmware']);
    expect(plan.targetsToUpdate).toEqual(['firmware']);
  });

  test.each([
    {
      label: 'a non-array value',
      forceUpdateTargets: 'firmware',
    },
    {
      label: 'an unknown target',
      forceUpdateTargets: ['firmware', 'unknown'],
    },
    {
      label: 'a duplicate target',
      forceUpdateTargets: ['firmware', 'firmware'],
    },
  ])('rejects $label in forceUpdateTargets', ({ forceUpdateTargets }) => {
    expectFirmwarePlanInvalid(() =>
      buildFirmwareUpdatePlan(createLegacyForceInput(forceUpdateTargets))
    );
  });

  test('rejects an explicitly forced legacy resource without a resource artifact', () => {
    expectFirmwarePlanInvalid(() => buildFirmwareUpdatePlan(createLegacyForceInput(['resource'])));
  });

  test.each([
    {
      executor: 'V2',
      deviceType: EDeviceType.Classic1s,
      bootloaderVersion: '2.1.2',
    },
    {
      executor: 'V3',
      deviceType: EDeviceType.Pro,
      bootloaderVersion: '2.8.4',
    },
  ])(
    'rejects a resource-only prepared plan that the $executor executor cannot run',
    ({ deviceType, bootloaderVersion }) => {
      expectFirmwarePlanInvalid(
        () =>
          buildFirmwareUpdatePlan({
            features: createFeatures({
              deviceType,
              firmwareVersion: '4.21.0',
              bootloaderVersion,
            }),
            firmwareType: EFirmwareType.Universal,
            platform: 'desktop',
            firmware: {
              status: 'valid',
              release: {
                url: 'https://firmware.onekey.so/legacy/firmware.bin',
                version: [4, 21, 0],
                expectedSize: 1024,
                fingerprint: '1'.repeat(64),
                resource: 'https://firmware.onekey.so/legacy/resource.zip',
                resourceExpectedSize: 4096,
                resourceFingerprint: '2'.repeat(64),
              },
            },
            ble: noUpdate,
            bootloader: noUpdate,
            forceUpdateTargets: ['resource'],
          }),
        'Legacy resource updates require a firmware target'
      );
    }
  );

  test.each([
    {
      executor: 'v2',
      deviceType: EDeviceType.Classic1s,
      bootloaderVersion: '2.1.2',
    },
    {
      executor: 'v3',
      deviceType: EDeviceType.Pro,
      bootloaderVersion: '2.8.4',
    },
  ])(
    'allows $executor config releases without optional integrity metadata',
    ({ executor, deviceType, bootloaderVersion }) => {
      const plan = buildFirmwareUpdatePlan({
        features: createFeatures({
          deviceType,
          firmwareVersion: '4.21.0',
          bootloaderVersion,
        }),
        firmwareType: EFirmwareType.Universal,
        platform: 'desktop',
        firmware: {
          status: 'valid',
          release: {
            url: 'https://firmware.onekey.so/legacy/firmware.bin',
            version: [4, 21, 0],
            fingerprint: '',
            resource: 'https://firmware.onekey.so/legacy/resource.zip',
            resourceFingerprint: '',
          },
        },
        ble: {
          status: 'valid',
          release: {
            webUpdate: 'https://firmware.onekey.so/legacy/ble.bin',
            version: [2, 3, 7],
            fingerprintWeb: '',
          },
        },
        bootloader: {
          status: 'valid',
          release: {
            bootloaderResource: 'https://firmware.onekey.so/legacy/bootloader.bin',
            bootloaderVersion: [2, 8, 4],
            bootloaderFingerprint: '',
          },
        },
        forceUpdateTargets: ['firmware', 'resource', 'ble', 'bootloader'],
      });

      expect(plan.executor).toBe(executor);
      expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual([
        'bootloader',
        'firmware',
        'resource',
        'ble',
      ]);
      expect(plan.artifacts.every(artifact => artifact.expectedSize === undefined)).toBe(true);
      expect(plan.artifacts.every(artifact => artifact.expectedSha256 === undefined)).toBe(true);
    }
  );

  test.each(['ble', 'bootloader'] as const)(
    'rejects the unsupported Pro2 %s force target',
    forceTarget => {
      expectFirmwarePlanInvalid(
        () =>
          buildFirmwareUpdatePlan(
            createProtocolV2ForceInput([forceTarget], {
              components: {
                applicationP1: {
                  target: 'APPLICATION_P1',
                  url: 'https://firmware.onekey.so/pro2/application-p1.bin',
                },
              },
            })
          ),
        'does not support forced'
      );
    }
  );

  test.each([
    {
      forceTarget: 'firmware' as const,
      release: {
        components: {},
      },
    },
    {
      forceTarget: 'resource' as const,
      release: {
        components: {
          applicationP1: {
            target: 'APPLICATION_P1',
            url: 'https://firmware.onekey.so/pro2/application-p1.bin',
            expectedSize: 1024,
            fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
          },
        },
      },
    },
  ])(
    'rejects a Pro2 $forceTarget force target not represented by an artifact',
    ({ forceTarget, release }) => {
      expectFirmwarePlanInvalid(() =>
        buildFirmwareUpdatePlan(createProtocolV2ForceInput([forceTarget], release))
      );
    }
  );

  test('limits a Pro2 firmware force to component artifacts', () => {
    const plan = buildFirmwareUpdatePlan(
      createProtocolV2ForceInput(['firmware'], {
        components: {
          applicationP1: {
            target: 'APPLICATION_P1',
            url: 'https://firmware.onekey.so/pro2/application-p1.bin',
            expectedSize: 1024,
            fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
          },
        },
      })
    );

    expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual(['component:app_v1']);
    expect(plan.targetsToUpdate).toEqual(['app_v1']);
  });

  test('rejects a prepared native plan without a stable device identity', () => {
    const features = createFeatures({
      deviceType: EDeviceType.Classic1s,
    });
    delete (features as Partial<Features>).serialNo;

    expect(() =>
      buildFirmwareUpdatePlan({
        features,
        firmwareType: EFirmwareType.Universal,
        platform: 'native',
        firmware: {
          status: 'outdated',
          release: {
            url: 'https://firmware.onekey.so/classic/firmware.bin',
            expectedSize: 1024,
            fingerprint: '1'.repeat(64),
          },
        },
        ble: noUpdate,
        bootloader: noUpdate,
      })
    ).toThrow('requires a stable device identity');
  });

  test('allows an identity-less Protocol V2 device while retaining the model binding', () => {
    const features = createFeatures({
      deviceType: EDeviceType.Pro2,
    });
    delete (features as Partial<Features>).serialNo;

    const plan = buildFirmwareUpdatePlan({
      features,
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'outdated',
        release: {
          components: {
            applicationP1: {
              target: 'APPLICATION_P1',
              url: 'https://firmware.onekey.so/pro2/application-p1.bin',
              expectedSize: 1024,
              fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
            },
          },
        },
      },
      ble: noUpdate,
      bootloader: noUpdate,
    });

    expect(plan).toMatchObject({
      executor: 'v4',
      deviceIdentity: 'unavailable',
      deviceModel: String(EDeviceType.Pro2),
    });

    const preparedPlan = prepareFirmwareUpdatePlan({
      plan,
      leaseRef: 'fwlease:00000000-0000-4000-8000-000000000004',
      artifacts: [
        {
          artifactId: 'component:app_v1',
          artifact: {
            artifactRef: `fw:${'1'.repeat(64)}`,
            size: 1024,
            sha256: '1'.repeat(64),
          },
        },
      ],
    });
    expect(() =>
      assertFirmwareUpdatePreparedPlanDeviceIdentity({
        preparedPlan,
        deviceIdentity: undefined,
        bootloaderMode: false,
        deviceModel: String(EDeviceType.Pro2),
      })
    ).not.toThrow();
    expect(() =>
      assertFirmwareUpdatePreparedPlanDeviceIdentity({
        preparedPlan,
        deviceIdentity: undefined,
        bootloaderMode: false,
        deviceModel: String(EDeviceType.Neo),
      })
    ).toThrow();
    expect(() =>
      assertFirmwareUpdatePreparedPlanDeviceIdentity({
        preparedPlan,
        deviceIdentity: undefined,
        bootloaderMode: false,
        deviceModel: String(EDeviceType.Classic2),
      })
    ).toThrow();
  });

  test('builds a v4 firmware update plan for Classic2 and rejects se02/se03/se04 targets', () => {
    const release = {
      installOrder: ['applicationP1', 'se01'],
      components: {
        applicationP1: {
          target: 'APPLICATION_P1',
          url: 'https://firmware.onekey.so/classic2/application-p1.bin',
          expectedSize: 1024,
          fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
        },
        se01: {
          target: 'SE01',
          url: 'https://firmware.onekey.so/classic2/se01.bin',
          expectedSize: 512,
          fingerprint: '2222222222222222222222222222222222222222222222222222222222222222',
        },
      },
    };
    const plan = buildProtocolV2FirmwareUpdatePlan({
      features: createFeatures({ deviceType: EDeviceType.Classic2 }),
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      release,
      targetsToUpdate: ['app_v1', 'se01'],
      resourceArchive: undefined,
    });
    expect(plan.executor).toBe('v4');
    expect(plan.deviceModel).toBe(String(EDeviceType.Classic2));
    expect(plan.targetsToUpdate).toEqual(['app_v1', 'se01']);

    expect(() =>
      buildProtocolV2FirmwareUpdatePlan({
        features: createFeatures({ deviceType: EDeviceType.Classic2 }),
        firmwareType: EFirmwareType.Universal,
        platform: 'desktop',
        release,
        targetsToUpdate: ['se02'],
        resourceArchive: undefined,
      })
    ).toThrow('Classic2 does not support Protocol V2 targets se02, se03, or se04');
  });

  test('maps the Pro2 component order without downloading artifacts', () => {
    const plan = buildFirmwareUpdatePlan({
      features: createFeatures({ deviceType: EDeviceType.Pro2 }),
      firmwareType: EFirmwareType.Universal,
      platform: 'desktop',
      firmware: {
        status: 'required',
        release: {
          installOrder: ['bootloader', 'applicationP1'],
          components: {
            applicationP1: {
              target: 'APPLICATION_P1',
              url: 'https://firmware.onekey.so/pro2/application-p1.bin',
              expectedSize: 1024,
              fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
            },
            bootloader: {
              target: 'BOOTLOADER',
              url: 'https://firmware.onekey.so/pro2/bootloader.bin',
              expectedSize: 2048,
              fingerprint: '2222222222222222222222222222222222222222222222222222222222222222',
            },
            se01: {
              target: 'SE01',
              url: 'https://firmware.onekey.so/pro2/se01.bin',
              expectedSize: 512,
              fingerprint: '3333333333333333333333333333333333333333333333333333333333333333',
            },
          },
        },
      },
      ble: noUpdate,
      bootloader: noUpdate,
    });

    expect(plan.executor).toBe('v4');
    expect(plan.artifacts.map(artifact => artifact.artifactId)).toEqual([
      'component:boot',
      'component:app_v1',
      'component:se01',
    ]);
    expect(plan.targetsToUpdate).toEqual(['boot', 'app_v1', 'se01']);
    expect(plan.artifacts[1]).toEqual(
      expect.objectContaining({
        expectedSize: 1024,
        expectedSha256: '1111111111111111111111111111111111111111111111111111111111111111',
      })
    );
  });

  test.each([
    {
      expectedSize: undefined,
      fingerprint: '1'.repeat(64),
    },
    {
      expectedSize: 1024,
      fingerprint: undefined,
    },
  ])('rejects a remote Pro2 component without complete integrity metadata', integrity => {
    expectFirmwarePlanInvalid(
      () =>
        buildFirmwareUpdatePlan({
          features: createFeatures({ deviceType: EDeviceType.Pro2 }),
          firmwareType: EFirmwareType.Universal,
          platform: 'desktop',
          firmware: {
            status: 'required',
            release: {
              components: {
                applicationP1: {
                  target: 'APPLICATION_P1',
                  url: 'https://firmware.onekey.so/pro2/application-p1.bin',
                  ...integrity,
                },
              },
            },
          },
          ble: noUpdate,
          bootloader: noUpdate,
        }),
      'integrity metadata is invalid'
    );
  });

  test('rejects Pro2 ROMLOADER because it requires a separate loader flow', () => {
    expect(() =>
      buildFirmwareUpdatePlan({
        features: createFeatures({ deviceType: EDeviceType.Pro2 }),
        firmwareType: EFirmwareType.Universal,
        platform: 'desktop',
        firmware: {
          status: 'required',
          release: {
            components: {
              romloader: {
                target: 'ROMLOADER',
                url: 'https://firmware.onekey.so/pro2/romloader.bin',
              },
            },
          },
        },
        ble: noUpdate,
        bootloader: noUpdate,
      })
    ).toThrow('ROMLOADER requires its dedicated loader flow');
  });

  test.each([
    {
      label: 'component target',
      release: {
        components: {
          application: {
            target: 'APPLICATION_P1',
            url: 'https://firmware.onekey.so/pro2/application.bin',
            expectedSize: 1024,
            fingerprint: '1111111111111111111111111111111111111111111111111111111111111111',
          },
          applicationDuplicate: {
            target: 'APPLICATION_P1',
            url: 'https://firmware.onekey.so/pro2/application-duplicate.bin',
            expectedSize: 1024,
            fingerprint: '2222222222222222222222222222222222222222222222222222222222222222',
          },
        },
      },
      expectedError: 'duplicates target app_v1',
    },
  ])('rejects a duplicate Pro2 $label', ({ release, expectedError }) => {
    expect(() =>
      buildFirmwareUpdatePlan({
        features: createFeatures({ deviceType: EDeviceType.Pro2 }),
        firmwareType: EFirmwareType.Universal,
        platform: 'desktop',
        firmware: {
          status: 'required',
          release,
        },
        ble: noUpdate,
        bootloader: noUpdate,
      })
    ).toThrow(expectedError);
  });

  test('produces a deterministic digest and binds it to the platform', () => {
    const input = {
      features: createFeatures({ deviceType: EDeviceType.Classic1s }),
      firmwareType: EFirmwareType.Universal,
      firmware: noUpdate,
      ble: noUpdate,
      bootloader: noUpdate,
    };
    const first = buildFirmwareUpdatePlan({ ...input, platform: 'native' });
    const second = buildFirmwareUpdatePlan({ ...input, platform: 'native' });
    const desktop = buildFirmwareUpdatePlan({ ...input, platform: 'desktop' });

    expect(first.planDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.planDigest).toBe(second.planDigest);
    expect(first.planDigest).not.toBe(desktop.planDigest);
  });

  test('normalizes a malformed artifact URL to FirmwarePlanInvalid', () => {
    let thrown: unknown;
    try {
      buildFirmwareUpdatePlan({
        features: createFeatures({ deviceType: EDeviceType.Classic1s }),
        firmwareType: EFirmwareType.Universal,
        platform: 'native',
        firmware: {
          status: 'outdated',
          release: {
            url: 'not a url',
            version: [3, 0, 0],
          },
        },
        ble: noUpdate,
        bootloader: noUpdate,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      params: {
        firmwareUpdateCode: 'FirmwarePlanInvalid',
      },
    });
  });

  test('binds trusted artifact integrity metadata into the plan digest', () => {
    const createPlan = (fingerprint: string) =>
      buildFirmwareUpdatePlan({
        features: createFeatures({ deviceType: EDeviceType.Classic1s }),
        firmwareType: EFirmwareType.Universal,
        platform: 'native',
        firmware: {
          status: 'outdated',
          release: {
            url: 'https://firmware.onekey.so/classic/firmware.bin',
            version: [3, 0, 0],
            expectedSize: 1024,
            fingerprint,
          },
        },
        ble: noUpdate,
        bootloader: noUpdate,
      });

    const first = createPlan('1111111111111111111111111111111111111111111111111111111111111111');
    const second = createPlan('2222222222222222222222222222222222222222222222222222222222222222');

    expect(first.artifacts[0]).toEqual(
      expect.objectContaining({
        expectedSize: 1024,
        expectedSha256: '1111111111111111111111111111111111111111111111111111111111111111',
      })
    );
    expect(first.planDigest).not.toBe(second.planDigest);
  });
});
