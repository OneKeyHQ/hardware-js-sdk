import { EDeviceType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { DataManager } from '../../src/data-manager';
import * as utils from '../../src/utils';
import { openFirmwareByteSource } from '../../src/api/firmware/FirmwareArtifactSource';
import {
  updateResourceFromSource,
  uploadFirmwareFromSource,
} from '../../src/api/firmware/uploadFirmware';

import type { Device } from '../../src/device/Device';
import type { FirmwareByteSource } from '../../src/api/firmware/FirmwareArtifactSource';

jest.mock('../../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

describe('uploadFirmwareFromSource', () => {
  it('serves legacy Touch firmware requests without materializing the complete artifact', async () => {
    const size = 700 * 1024;
    const requestedRanges: Array<{ offset: number; length: number }> = [];
    const source: FirmwareByteSource = {
      size,
      readAt: jest.fn((offset: number, length: number) => {
        requestedRanges.push({ offset, length });
        return Promise.resolve(new ArrayBuffer(length));
      }),
      close: jest.fn(() => Promise.resolve()),
    };
    let nextOffset = 0;
    const requestedLength = 128 * 1024;
    const typedCall = jest.fn((type: string) => {
      if (type === 'FirmwareErase') {
        return Promise.resolve({
          type: 'FirmwareRequest',
          message: {
            offset: nextOffset,
            length: Math.min(requestedLength, size - nextOffset),
          },
        });
      }
      if (type === 'FirmwareUpload') {
        nextOffset += Math.min(requestedLength, size - nextOffset);
        if (nextOffset < size) {
          return Promise.resolve({
            type: 'FirmwareRequest',
            message: {
              offset: nextOffset,
              length: Math.min(requestedLength, size - nextOffset),
            },
          });
        }
        return Promise.resolve({
          type: 'Success',
          message: { message: 'installed' },
        });
      }
      return Promise.reject(new Error(`Unexpected command: ${type}`));
    });
    const device = {
      features: undefined,
      emit: jest.fn(),
      getCurrentDeviceType: () => EDeviceType.Touch,
      toMessageObject: () => ({}),
    } as unknown as Device;

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).resolves.toEqual({ message: 'installed' });

    expect(requestedRanges).toHaveLength(Math.ceil(size / requestedLength));
    expect(requestedRanges.every(({ length }) => length <= 256 * 1024)).toBe(true);
    expect(requestedRanges.some(({ length }) => length === size)).toBe(false);
  });
});

describe('updateResourceFromSource', () => {
  it('serves the remaining bytes when Touch requests a full final resource chunk', async () => {
    const chunkSize = 16 * 1024;
    const bytes = new Uint8Array(chunkSize * 2 + 3);
    bytes.fill(0x5a, chunkSize, chunkSize * 2);
    bytes.set([1, 2, 3], chunkSize * 2);
    const source = await openFirmwareByteSource({ binary: bytes.buffer });
    if (!source) {
      throw new Error('Expected a firmware byte source');
    }
    const readAt = jest.spyOn(source, 'readAt');
    const typedCall = jest
      .fn()
      .mockResolvedValueOnce({
        type: 'ResourceRequest',
        message: { offset: chunkSize, data_length: chunkSize },
      })
      .mockResolvedValueOnce({
        type: 'ResourceRequest',
        message: { offset: chunkSize * 2, data_length: chunkSize },
      })
      .mockResolvedValueOnce({ type: 'Success', message: { message: 'updated' } });

    try {
      await expect(
        updateResourceFromSource(typedCall as never, 'icon.png', source)
      ).resolves.toEqual({ message: 'updated' });
      expect(typedCall).toHaveBeenCalledTimes(3);
      expect(readAt).toHaveBeenNthCalledWith(2, chunkSize, chunkSize);
      expect(readAt).toHaveBeenNthCalledWith(3, chunkSize * 2, 3);
      expect(typedCall).toHaveBeenNthCalledWith(
        2,
        'ResourceAck',
        ['ResourceRequest', 'Success'],
        expect.objectContaining({ data_chunk: '5a'.repeat(chunkSize) })
      );
      expect(typedCall).toHaveBeenNthCalledWith(
        3,
        'ResourceAck',
        ['ResourceRequest', 'Success'],
        expect.objectContaining({ data_chunk: '010203' })
      );
    } finally {
      await source.close();
    }
  });

  it('rejects a resource request starting beyond the last byte', async () => {
    const source = await openFirmwareByteSource({ binary: new Uint8Array(3).buffer });
    if (!source) {
      throw new Error('Expected a firmware byte source');
    }
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'ResourceRequest',
      message: { offset: source.size, data_length: 16 * 1024 },
    });

    try {
      await expect(
        updateResourceFromSource(typedCall as never, 'icon.png', source)
      ).rejects.toThrow('Device requested an invalid firmware resource range');
      expect(typedCall).toHaveBeenCalledTimes(1);
    } finally {
      await source.close();
    }
  });
});

describe('uploadFirmwareFromSource eMMC USB link recovery', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createProBootloaderDevice = (
    typedCall: jest.Mock,
    serialNo = 'SN_PRO_ORIG',
    path = 'SN_PRO_ORIG',
    rawTransportCall?: jest.Mock
  ) => {
    const commands = { typedCall, mainId: path, disposed: false };
    const transportCall =
      rawTransportCall ??
      jest.fn(() =>
        Promise.resolve({
          type: 'Features',
          message: {
            bootloader_mode: true,
            onekey_serial_no: serialNo,
            device_id: 'DEV_ORIG',
          },
        })
      );
    const connectorAcquire = jest.fn(async (acquirePath: string) => `${acquirePath}-reacquired`);
    const connectorRelease = jest.fn().mockResolvedValue(undefined);
    const device = {
      features: {
        bootloader_mode: true,
        bootloader_version: '2.5.0',
        onekey_serial_no: serialNo,
        firmwarePresent: true,
      },
      originalDescriptor: {
        id: path,
        path,
        commType: 'usb' as const,
        protocolType: 'V1' as const,
      },
      mainId: path,
      keepSession: true,
      deviceAcquired: true,
      commands,
      emit: jest.fn(),
      getCurrentDeviceType: () => EDeviceType.Pro,
      getCurrentSerialNo: () => serialNo,
      getCurrentDeviceId: () => 'DEV_ORIG',
      isBootloader: () => true,
      getCommands: () => commands,
      toMessageObject: () => ({}),
      updateFromCache: jest.fn(),
      updateDescriptor: jest.fn((desc: any) => {
        device.originalDescriptor = desc;
      }),
      release: jest.fn().mockResolvedValue(undefined),
      acquire: jest.fn(async () => {
        device.mainId = `${path}-reacquired`;
      }),
      deviceConnector: {
        enumerate: jest.fn().mockResolvedValue({
          descriptors: [{ id: path, path, commType: 'usb', protocolType: 'V1' }],
        }),
        acquire: connectorAcquire,
        release: connectorRelease,
        transport: {
          call: transportCall,
        },
      },
    };
    return device as unknown as Device & {
      acquire: jest.Mock;
      release: jest.Mock;
      updateFromCache: jest.Mock;
      updateDescriptor: jest.Mock;
      commands: { mainId: string; disposed: boolean };
      deviceConnector: {
        enumerate: jest.Mock;
        acquire: jest.Mock;
        release: jest.Mock;
        transport: { call: jest.Mock };
      };
    };
  };

  it('reconnects and retries in place when USB link fails on offset 0 (overwrite=true)', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    const emmcWrites: Array<{ offset: number; overwrite: boolean; append: boolean; mainId: string }> =
      [];
    let failFirstWrite = true;
    const typedCall = jest.fn((method: string, _expectType: unknown, params: any) => {
      if (method === 'EmmcFileWrite') {
        emmcWrites.push({
          offset: params.file.offset,
          overwrite: params.overwrite,
          append: params.append,
          mainId: device.commands.mainId,
        });
        if (failFirstWrite) {
          failFirstWrite = false;
          return Promise.reject(
            ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed')
          );
        }
        return Promise.resolve({
          type: 'EmmcFile',
          message: { processed_byte: params.file.len },
        });
      }
      if (method === 'FirmwareUpdateEmmc') {
        return Promise.resolve({ type: 'Success', message: { message: 'ok' } });
      }
      return Promise.reject(new Error(`Unexpected call: ${method}`));
    });

    const device = createProBootloaderDevice(typedCall);

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).resolves.toEqual({ message: 'ok' });

    expect(device.deviceConnector.acquire).toHaveBeenCalledTimes(1);
    expect(device.deviceConnector.transport.call).toHaveBeenCalledWith(
      'SN_PRO_ORIG-reacquired',
      'GetFeatures',
      {},
      { timeoutMs: 5000 }
    );
    expect(typedCall).not.toHaveBeenCalledWith('GetFeatures', expect.anything(), expect.anything());
    expect(typedCall).toHaveBeenCalledWith(
      'FirmwareUpdateEmmc',
      'Success',
      expect.objectContaining({ path: '0:firmware.bin', reboot_on_success: true }),
      { waitForUserInteraction: true }
    );
    expect(emmcWrites).toEqual([
      { offset: 0, overwrite: true, append: false, mainId: 'SN_PRO_ORIG' },
      { offset: 0, overwrite: true, append: false, mainId: 'SN_PRO_ORIG-reacquired' },
    ]);
  });

  it('reconnects and restarts staging from offset 0 when USB link fails on an append chunk (offset > 0)', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize * 2,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    const emmcWrites: Array<{ offset: number; overwrite: boolean; append: boolean }> = [];
    let failFirstAppend = true;
    const typedCall = jest.fn((method: string, _expectType: unknown, params: any) => {
      if (method === 'EmmcFileWrite') {
        emmcWrites.push({
          offset: params.file.offset,
          overwrite: params.overwrite,
          append: params.append,
        });
        if (params.file.offset > 0 && failFirstAppend) {
          failFirstAppend = false;
          return Promise.reject(
            ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed')
          );
        }
        return Promise.resolve({
          type: 'EmmcFile',
          message: { processed_byte: params.file.len },
        });
      }
      if (method === 'FirmwareUpdateEmmc') {
        return Promise.resolve({ type: 'Success', message: { message: 'ok' } });
      }
      return Promise.reject(new Error(`Unexpected call: ${method}`));
    });

    const device = createProBootloaderDevice(typedCall);

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).resolves.toEqual({ message: 'ok' });

    expect(device.deviceConnector.acquire).toHaveBeenCalledTimes(1);
    expect(emmcWrites).toEqual([
      { offset: 0, overwrite: true, append: false },
      { offset: chunkSize, overwrite: false, append: true },
      // After link loss on append chunk, staging restarts cleanly at offset 0 with overwrite=true.
      { offset: 0, overwrite: true, append: false },
      { offset: chunkSize, overwrite: false, append: true },
    ]);
  });

  it('closes and rejects a different bootloader or PIN-prompting peripheral outside device commands even with keepSession=true', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    const typedCall = jest.fn(() =>
      Promise.reject(ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed'))
    );
    // Simulate an adversarial peripheral responding with PinMatrixRequest to raw GetFeatures.
    const rawTransportCall = jest.fn().mockResolvedValue({
      type: 'PinMatrixRequest',
      message: { type: 1 },
    });

    const device = createProBootloaderDevice(typedCall, 'SN_PRO_ORIG', 'SN_PRO_ORIG', rawTransportCall);

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.EmmcFileWriteFirmwareError });

    // Candidate was probed via raw transport, never adopted into device.commands, and closed directly.
    expect(device.deviceConnector.release).toHaveBeenCalledWith('SN_PRO_ORIG-reacquired', true, false);
    expect(device.updateDescriptor).not.toHaveBeenCalled();
    expect(device.commands.mainId).toBe('SN_PRO_ORIG');
    // Aborts staging immediately on identity mismatch without retrying.
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a swapped bootloader shares a synthesized or placeholder path with a new native handle', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    const typedCall = jest.fn(() =>
      Promise.reject(ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed'))
    );

    const synthesizedPath = 'usb-1209-53c1-OneKey';
    const device = createProBootloaderDevice(typedCall, '', synthesizedPath);
    device.getCurrentDeviceId = () => '';
    (device.originalDescriptor as { device?: unknown }).device = '/dev/bus/usb/001/002';
    (device.deviceConnector.enumerate as jest.Mock).mockResolvedValue({
      descriptors: [
        {
          id: synthesizedPath,
          path: synthesizedPath,
          commType: 'usb',
          protocolType: 'V1',
          device: '/dev/bus/usb/001/003',
        },
      ],
    });

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).rejects.toMatchObject({ errorCode: HardwareErrorCode.EmmcFileWriteFirmwareError });

    expect(device.deviceConnector.acquire).not.toHaveBeenCalled();
  });

  it('matches live bootloader features reporting legacy onekey_serial and replugged handle among multiple USB devices', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    let failFirstWrite = true;
    const typedCall = jest.fn((method: string, _expectType: unknown, params: any) => {
      if (method === 'EmmcFileWrite') {
        if (failFirstWrite) {
          failFirstWrite = false;
          return Promise.reject(
            ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed')
          );
        }
        return Promise.resolve({
          type: 'EmmcFile',
          message: { processed_byte: params.file.len },
        });
      }
      if (method === 'FirmwareUpdateEmmc') {
        return Promise.resolve({ type: 'Success', message: { message: 'ok' } });
      }
      return Promise.reject(new Error(`Unexpected call: ${method}`));
    });
    const rawTransportCall = jest.fn().mockResolvedValue({
      type: 'Features',
      message: {
        bootloader_mode: true,
        // Legacy V1 field only (no onekey_serial_no / serial_no)
        onekey_serial: 'SN_LEGACY_V1',
      },
    });

    const device = createProBootloaderDevice(typedCall, 'SN_LEGACY_V1', 'SN_LEGACY_V1', rawTransportCall);
    (device.originalDescriptor as { device?: unknown }).device = '/dev/bus/usb/001/002';
    // Replugged original device gets a new native handle (/001/004) while another device (/001/005) is also online.
    (device.deviceConnector.enumerate as jest.Mock).mockResolvedValue({
      descriptors: [
        {
          id: 'SN_OTHER_ONLINE',
          path: 'SN_OTHER_ONLINE',
          commType: 'usb',
          protocolType: 'V1',
          device: '/dev/bus/usb/001/005',
        },
        {
          id: 'SN_LEGACY_V1',
          path: 'SN_LEGACY_V1',
          commType: 'usb',
          protocolType: 'V1',
          device: '/dev/bus/usb/001/004',
        },
      ],
    });

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).resolves.toEqual({ message: 'ok' });

    expect(device.deviceConnector.acquire).toHaveBeenCalledTimes(1);
    expect(rawTransportCall).toHaveBeenCalledWith(
      'SN_LEGACY_V1-reacquired',
      'GetFeatures',
      {},
      { timeoutMs: 5000 }
    );
  });

  it('keeps retrying reconnect after a transient GetFeatures probe timeout closes the candidate session', async () => {
    jest.spyOn(utils, 'wait').mockResolvedValue(undefined);
    jest.spyOn(DataManager, 'getSettings').mockReturnValue('react-native-usb' as never);

    const chunkSize = 128 * 1024;
    const source: FirmwareByteSource = {
      size: chunkSize,
      readAt: jest.fn((_offset: number, length: number) => Promise.resolve(new ArrayBuffer(length))),
      close: jest.fn(() => Promise.resolve()),
    };

    let failFirstWrite = true;
    let probeAttempts = 0;
    const rawTransportCall = jest.fn(() => {
      probeAttempts += 1;
      if (probeAttempts === 1) {
        return Promise.reject(
          ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer timeout')
        );
      }
      return Promise.resolve({
        type: 'Features',
        message: {
          bootloader_mode: true,
          onekey_serial_no: 'SN_PRO_ORIG',
        },
      });
    });
    const typedCall = jest.fn((method: string, _expectType: unknown, params: any) => {
      if (method === 'EmmcFileWrite') {
        if (failFirstWrite) {
          failFirstWrite = false;
          return Promise.reject(
            ERRORS.TypedError(HardwareErrorCode.NetworkError, 'USB transfer failed')
          );
        }
        return Promise.resolve({
          type: 'EmmcFile',
          message: { processed_byte: params.file.len },
        });
      }
      if (method === 'FirmwareUpdateEmmc') {
        return Promise.resolve({ type: 'Success', message: { message: 'ok' } });
      }
      return Promise.reject(new Error(`Unexpected call: ${method}`));
    });

    const device = createProBootloaderDevice(typedCall, 'SN_PRO_ORIG', 'SN_PRO_ORIG', rawTransportCall);

    await expect(
      uploadFirmwareFromSource('firmware', typedCall as never, jest.fn(), device, source)
    ).resolves.toEqual({ message: 'ok' });

    expect(probeAttempts).toBe(2);
    expect(device.deviceConnector.acquire).toHaveBeenCalledTimes(2);
    expect(device.deviceConnector.release).toHaveBeenCalledWith('SN_PRO_ORIG-reacquired', true, false);
  });
});
