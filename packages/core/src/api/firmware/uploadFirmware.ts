import semver from 'semver';
import { blake2s } from '@noble/hashes/blake2s';
import JSZip from 'jszip';
import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { LoggerNames, getDeviceBootloaderVersion, getLogger, wait } from '../../utils';
import {
  resolveDeviceBootloaderMode,
  resolveDeviceSerialNo,
} from '../../utils/deviceFeaturesCompat';
import { DEVICE, UI_REQUEST, createUiMessage } from '../../events';
import { DeviceModelToTypes } from '../../types';
import { bytesToHex } from '../helpers/hexUtils';
import { DataManager } from '../../data-manager';
import TransportManager from '../../data-manager/TransportManager';
import { isBleCommType } from '../../data-manager/activeCommType';
import { DevicePool } from '../../device/DevicePool';
import { buildProtocolV1FeaturesPayload } from '../../deviceProfile';
import { openFirmwareByteSource, readFirmwareByteSourceFully } from './FirmwareArtifactSource';

import type { KnownDevice } from '../../types';
import type { TypedCall, TypedResponseMessage } from '../../device/DeviceCommands';
import type { PROTO } from '../../constants';
import type { CoreMessage, IFirmwareUpdateProgressType } from '../../events';
import type { Success } from '@onekeyfe/hd-transport';
import type { Device } from '../../device/Device';
import type { FirmwareByteSource } from './FirmwareArtifactSource';

const NEW_BOOT_UPRATE_FIRMWARE_VERSION = '2.4.5';
const SESSION_ERROR = 'session not found';
const FIRMWARE_UPDATE_CONFIRM = 'Firmware install confirmed';
const MAX_EMMC_STAGING_RESTARTS = 3;

class EmmcRestartStagingError extends Error {
  constructor() {
    super('Restart eMMC firmware staging from offset 0');
    this.name = 'EmmcRestartStagingError';
  }
}

const normalizeHardwareSerialNo = (serialNo?: string | null): string | undefined => {
  const trimmed = serialNo?.trim();
  if (!trimmed || /^0+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
};

const isStableUsbRoutePath = (path?: string): path is string =>
  Boolean(
    path &&
      !/^0+$/.test(path) &&
      !/^usb-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(path) &&
      !/^\/dev\//.test(path)
  );

type OriginalUsbIdentity = {
  serialNo?: string;
  deviceId?: string;
  stablePath?: string;
  usbHandle?: unknown;
  protocolType?: Device['originalDescriptor']['protocolType'];
};

const getOriginalUsbIdentity = (device: Device): OriginalUsbIdentity => {
  const path = device.originalDescriptor?.path || undefined;
  return {
    serialNo: normalizeHardwareSerialNo(
      device.getCurrentSerialNo?.() || resolveDeviceSerialNo(device.features)
    ),
    deviceId: device.getCurrentDeviceId?.() || undefined,
    stablePath: isStableUsbRoutePath(path) ? path : undefined,
    usbHandle: (device.originalDescriptor as { device?: unknown } | undefined)?.device,
    protocolType: device.originalDescriptor?.protocolType,
  };
};

const matchesLiveBootloaderIdentity = (
  expected: OriginalUsbIdentity,
  liveFeatures: Record<string, unknown> | undefined,
  candidateHandle: unknown
): boolean => {
  if (!liveFeatures || !resolveDeviceBootloaderMode(liveFeatures as never)) {
    return false;
  }
  const liveSerialNo = normalizeHardwareSerialNo(resolveDeviceSerialNo(liveFeatures as never));
  if (expected.serialNo) {
    return liveSerialNo === expected.serialNo;
  }
  const liveDeviceId = (liveFeatures.device_id as string | undefined) || undefined;
  if (expected.deviceId) {
    return liveDeviceId === expected.deviceId;
  }
  // When neither serialNo nor deviceId is available on the original device, never trust
  // a synthesized or placeholder path alone; require the exact same native USB handle.
  if (expected.usbHandle !== undefined && candidateHandle !== undefined) {
    return candidateHandle === expected.usbHandle;
  }
  // Fail closed: never stage firmware on a bootloader whose live identity cannot be
  // positively verified against the original target.
  return false;
};

const isUsbLinkFailureError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    errorCode?: unknown;
    message?: string;
    response?: { data?: string };
  };
  if (
    (err.message && err.message.indexOf(SESSION_ERROR) > -1) ||
    (err.response?.data && err.response.data.indexOf(SESSION_ERROR) > -1)
  ) {
    return true;
  }
  return (
    err.errorCode === HardwareErrorCode.NetworkError ||
    err.errorCode === HardwareErrorCode.DeviceNotFound
  );
};

type BootloaderReconnectResult = 'reconnected' | 'not-found' | 'identity-mismatch';

const reconnectOriginalBootloaderUsbDevice = async (
  device: Device,
  expected: OriginalUsbIdentity
): Promise<BootloaderReconnectResult> => {
  const connector = device.deviceConnector;
  const transport = connector?.transport ?? TransportManager.getTransport();
  if (!connector || !transport) {
    return 'not-found';
  }
  const deviceDiff = await connector.enumerate();
  const devicesDescriptor = deviceDiff?.descriptors ?? [];
  // Require an unambiguous candidate descriptor (never guess across multiple peripherals
  // without a unique verified match). Prefer the same native handle first, then fall back
  // to a unique stable USB routing path (e.g. serial) when the original device replugged
  // on a new handle while another OneKey USB device is also attached.
  let candidateDescriptors = devicesDescriptor;
  if (devicesDescriptor.length > 1) {
    const byHandle =
      expected.usbHandle !== undefined
        ? devicesDescriptor.filter(d => (d as { device?: unknown }).device === expected.usbHandle)
        : [];
    if (byHandle.length > 0) {
      candidateDescriptors = byHandle;
    } else {
      const stableRouteKey = expected.serialNo || expected.stablePath;
      candidateDescriptors = stableRouteKey
        ? devicesDescriptor.filter(d => d.path === stableRouteKey)
        : [];
    }
  }
  if (candidateDescriptors.length !== 1) {
    return 'not-found';
  }
  const [descriptor] = candidateDescriptors;
  const candidateHandle = (descriptor as { device?: unknown }).device;
  if (
    !expected.serialNo &&
    !expected.deviceId &&
    (expected.usbHandle === undefined || candidateHandle !== expected.usbHandle)
  ) {
    return 'identity-mismatch';
  }

  // Acquire and probe the candidate OUTSIDE device's active command session using the
  // raw transport GetFeatures call (never DeviceCommands.typedCall, which handles
  // PinMatrixRequest / PassphraseRequest). Only adopt the session after live identity
  // verification passes; on mismatch, close the candidate directly (bypassing keepSession).
  const acquired = await connector.acquire(
    descriptor.path,
    null,
    undefined,
    expected.protocolType,
    undefined,
    undefined,
    undefined,
    undefined,
    descriptor.commType
  );
  const session = typeof acquired === 'string' ? acquired : undefined;
  if (!session) {
    return 'not-found';
  }

  try {
    const response = await transport.call(session, 'GetFeatures', {}, { timeoutMs: 5000 });
    const liveFeatures =
      response?.type === 'Features'
        ? (response.message as Record<string, unknown> | undefined)
        : undefined;
    if (!matchesLiveBootloaderIdentity(expected, liveFeatures, candidateHandle)) {
      await connector.release(session, true, false).catch(() => undefined);
      return 'identity-mismatch';
    }
  } catch (error) {
    await connector.release(session, true, false).catch(() => undefined);
    throw error;
  }

  // Adopt the exact verified session onto device (zero TOCTOU gap between probe and writes).
  device.updateDescriptor?.({ ...descriptor, session } as never, true);
  device.mainId = session;
  (device as { deviceAcquired?: boolean }).deviceAcquired = true;
  if (device.commands) {
    device.commands.disposed = false;
  }
  device.getCommands().mainId = session;
  return 'reconnected';
};

const Log = getLogger(LoggerNames.Method);

const isDeviceDisconnectedError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('device was disconnected') ||
    message.includes('transferIn') ||
    message.includes('USBDevice')
  );
};

const postConfirmationMessage = (device: Device) => {
  // only if firmware is already installed. fresh device does not require button confirmation
  if (device.features?.firmwarePresent) {
    device.emit(DEVICE.BUTTON, device, { code: 'ButtonRequest_FirmwareUpdate' });
  }
};

const postProgressMessage = (
  device: Device,
  progress: number,
  progressType: IFirmwareUpdateProgressType,
  postMessage: (message: CoreMessage) => void
) => {
  postMessage(
    createUiMessage(UI_REQUEST.FIRMWARE_PROGRESS, {
      device: device.toMessageObject() as KnownDevice,
      progress,
      progressType,
    })
  );
};

const postProcessingMessage = (
  type: 'firmware' | 'ble' | 'bootloader' | 'resource',
  postMessage: (message: CoreMessage) => void
) => {
  postMessage(
    createUiMessage(UI_REQUEST.FIRMWARE_PROCESSING, {
      type,
    })
  );
};

const postProgressTip = (
  device: Device,
  message: string,
  postMessage: (message: CoreMessage) => void
) => {
  postMessage(
    createUiMessage(UI_REQUEST.FIRMWARE_TIP, {
      device: device.toMessageObject() as KnownDevice,
      data: {
        message,
      },
    })
  );
};

export const waitBleInstall = async (updateType: string) => {
  if (updateType === 'ble') {
    // wait for device install
    await wait(10 * 1000);
  }
};

const toArrayBuffer = (payload: ArrayBuffer | Buffer): ArrayBuffer => {
  if (payload instanceof ArrayBuffer) {
    return payload;
  }
  return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength).slice().buffer;
};

export const uploadFirmwareFromSource = async (
  updateType: 'firmware' | 'ble',
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  source: FirmwareByteSource,
  rebootOnSuccess?: boolean,
  isUpdateBootloader?: boolean
) => {
  const deviceType = device.getCurrentDeviceType();
  if (DeviceModelToTypes.model_mini.includes(deviceType)) {
    postConfirmationMessage(device);
    postProgressTip(device, 'ConfirmOnDevice', postMessage);

    const isFirmware = updateType === 'firmware';

    if (isFirmware && !isUpdateBootloader) {
      const newFeatures = await typedCall('GetFeatures', 'Features', {});
      const deviceBootloaderVersion = getDeviceBootloaderVersion(
        buildProtocolV1FeaturesPayload(newFeatures.message, device.features)
      ).join('.');
      const supportUpgradeFileHeader = semver.gte(deviceBootloaderVersion, '2.1.0');
      Log.debug('supportUpgradeFileHeader:', supportUpgradeFileHeader);

      if (supportUpgradeFileHeader) {
        // Extract and validate firmware header (first 1KB)
        const HEADER_SIZE = 1024;
        if (source.size < HEADER_SIZE) {
          throw ERRORS.TypedError(
            HardwareErrorCode.RuntimeError,
            `firmware payload too small: ${source.size} bytes, expected at least ${HEADER_SIZE} bytes`
          );
        }

        Log.debug('Uploading firmware header:', {
          size: HEADER_SIZE,
          totalSize: source.size,
        });
        postProgressTip(device, 'UploadingFirmwareHeader', postMessage);

        const header = new Uint8Array(await source.readAt(0, HEADER_SIZE));

        try {
          const headerRes = await typedCall('UpgradeFileHeader', 'Success', {
            data: bytesToHex(header),
          });

          const isUnknownMessage = headerRes.message?.message?.includes('Failure_UnknownMessage');

          if (headerRes.type !== 'Success' && !isUnknownMessage) {
            Log.error('Firmware header upload failed:', headerRes);
            throw ERRORS.TypedError(
              HardwareErrorCode.RuntimeError,
              'failed to upload firmware header'
            );
          }
        } catch (error) {
          Log.error('Firmware header upload failed:', error);
          const message = error instanceof Error ? error.message : String(error ?? '');
          if (!message.includes('Failure_UnknownMessage')) {
            throw error;
          }
        }
        Log.debug('Firmware header uploaded successfully');
      }
    }

    const eraseCommand = isFirmware ? 'FirmwareErase' : 'FirmwareErase_ex';
    const eraseRes = await typedCall(
      eraseCommand as unknown as any,
      'Success',
      {},
      { waitForUserInteraction: true }
    );
    if (eraseRes.type !== 'Success') {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'erase firmware error');
    }
    postProgressTip(device, 'FirmwareEraseSuccess', postMessage);

    postProgressMessage(device, 0, 'installingFirmware', postMessage);
    let updateResponse: TypedResponseMessage<'Success'>;
    try {
      // Classic/Mini bootloaders accept one protobuf payload and do not expose
      // a request-range protocol. Other device families remain fully streamed.
      const payload = await readFirmwareByteSourceFully(source);
      updateResponse = await typedCall(
        'FirmwareUpload',
        'Success',
        {
          payload,
        },
        { waitForUserInteraction: true }
      );
    } catch (error) {
      if (isDeviceDisconnectedError(error)) {
        Log.log('Rebooting device');
        updateResponse = {
          type: 'Success',
          message: { message: FIRMWARE_UPDATE_CONFIRM },
        };
      } else {
        throw error;
      }
    }
    postProgressMessage(device, 100, 'installingFirmware', postMessage);

    await waitBleInstall(updateType);
    if (updateResponse.type !== 'Success') {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'install firmware error');
    }
    return updateResponse.message;
  }

  if (DeviceModelToTypes.model_touch.includes(deviceType)) {
    if (device.features) {
      const bootloaderVersion = getDeviceBootloaderVersion(device.features);
      if (semver.gte(bootloaderVersion.join('.'), NEW_BOOT_UPRATE_FIRMWARE_VERSION)) {
        const response = await newTouchUpdateProcess(
          updateType,
          postMessage,
          device,
          source,
          rebootOnSuccess
        );
        return response.message;
      }
    }

    postConfirmationMessage(device);
    postProgressTip(device, 'ConfirmOnDevice', postMessage);
    const length = source.size;

    let response = await typedCall(
      'FirmwareErase',
      ['FirmwareRequest', 'Success'],
      { length },
      { waitForUserInteraction: true }
    );
    postProgressTip(device, 'FirmwareEraseSuccess', postMessage);
    while (response.type !== 'Success') {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const start = response.message.offset!;
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const end = response.message.offset! + response.message.length!;
      const chunk = await source.readAt(start, end - start);

      if (start > 0) {
        postProgressMessage(
          device,
          Math.round((start / length) * 100),
          'transferData',
          postMessage
        );
      }

      response = await typedCall('FirmwareUpload', ['FirmwareRequest', 'Success'], {
        payload: chunk,
      });
      // @ts-expect-error
      if (response.type === 'CallMethodError') {
        throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'upload firmware error');
      }
    }

    postProgressMessage(device, 100, 'transferData', postMessage);

    await waitBleInstall(updateType);
    return response.message;
  }

  throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'uploadFirmware: unknown device model');
};

export const uploadFirmware = async (
  updateType: 'firmware' | 'ble',
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  {
    payload,
    rebootOnSuccess,
  }: PROTO.FirmwareUpload & {
    rebootOnSuccess?: boolean;
  },
  isUpdateBootloader?: boolean
) => {
  const source = await openFirmwareByteSource({
    binary: toArrayBuffer(payload),
  });
  if (!source) {
    throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'firmware payload is empty');
  }
  try {
    return await uploadFirmwareFromSource(
      updateType,
      typedCall,
      postMessage,
      device,
      source,
      rebootOnSuccess,
      isUpdateBootloader
    );
  } finally {
    await source.close();
  }
};

const newTouchUpdateProcess = async (
  updateType: 'firmware' | 'ble',
  postMessage: (message: CoreMessage) => void,
  device: Device,
  source: FirmwareByteSource,
  rebootOnSuccess = true
) => {
  let typedCall = device.getCommands().typedCall.bind(device.getCommands());
  postProgressTip(device, 'StartTransferData', postMessage);
  // Write File
  const filePath = `0:${updateType === 'ble' ? 'ble-' : ''}firmware.bin`;
  const env = DataManager.getSettings('env');
  const commType = device?.originalDescriptor?.commType;
  const isBle = commType ? isBleCommType(commType) : DataManager.isBleConnect(env);
  const perPackageSize = isBle ? 16 : 128;
  const chunkSize = 1024 * perPackageSize;
  const totalChunks = Math.ceil(source.size / chunkSize);
  for (let stagingAttempt = 0; stagingAttempt <= MAX_EMMC_STAGING_RESTARTS; stagingAttempt++) {
    let offset = 0;
    let shouldRestartStaging = false;
    for (let i = 0; i < totalChunks; i++) {
      const chunkStart = i * chunkSize;
      const chunkEnd = Math.min(chunkStart + chunkSize, source.size);
      const chunkLength = chunkEnd - chunkStart;
      const chunk = await source.readAt(chunkStart, chunkLength);
      const overwrite = i === 0;
      const progress = Math.round(((i + 1) / totalChunks) * 100);
      try {
        const writeRes = await emmcFileWriteWithRetry(
          device,
          filePath,
          chunkLength,
          offset,
          chunk,
          overwrite,
          progress
        );
        // @ts-expect-error
        offset += writeRes.message.processed_byte;
        postProgressMessage(device, progress, 'transferData', postMessage);
      } catch (error) {
        if (error instanceof EmmcRestartStagingError) {
          if (stagingAttempt < MAX_EMMC_STAGING_RESTARTS) {
            Log.warn(
              `Restarting eMMC firmware staging from offset 0 after USB link recovery (${
                stagingAttempt + 1
              }/${MAX_EMMC_STAGING_RESTARTS})`
            );
            shouldRestartStaging = true;
            break;
          }
          throw ERRORS.TypedError(
            HardwareErrorCode.EmmcFileWriteFirmwareError,
            'transfer data error'
          );
        }
        throw error;
      }
    }
    if (!shouldRestartStaging) {
      break;
    }
  }

  postConfirmationMessage(device);
  postProgressTip(device, 'ConfirmOnDevice', postMessage);
  postProgressTip(device, 'InstallingFirmware', postMessage);
  typedCall = device.getCommands().typedCall.bind(device.getCommands());
  // Firmware Update
  let response: TypedResponseMessage<'Success'>;
  try {
    response = await typedCall(
      'FirmwareUpdateEmmc',
      'Success',
      {
        path: filePath,
        reboot_on_success: rebootOnSuccess,
      },
      { waitForUserInteraction: true }
    );
  } catch (error) {
    if (isDeviceDisconnectedError(error)) {
      Log.log('Rebooting device');
      response = {
        type: 'Success',
        message: { message: FIRMWARE_UPDATE_CONFIRM },
      } as TypedResponseMessage<'Success'>;
    } else {
      throw error;
    }
  }

  if (
    response.type === 'Success' &&
    (response as any)?.message?.message === FIRMWARE_UPDATE_CONFIRM
  ) {
    const timeout = 2 * 60 * 1000;
    // eslint-disable-next-line no-constant-condition
    // Check if timeout exceeded
    const startTime = Date.now();
    const isBleReconnect = commType ? isBleCommType(commType) : DataManager.isBleConnect(env);
    while (Date.now() - startTime < timeout) {
      try {
        if (isBleReconnect) {
          try {
            await device.deviceConnector?.acquire(
              device.originalDescriptor.id,
              null,
              true,
              device.originalDescriptor.protocolType
            );
            const typedCall = device.getCommands().typedCall.bind(device.getCommands());
            await Promise.race([
              typedCall('Initialize', 'Features', {}),
              new Promise((_, reject) => {
                setTimeout(() => {
                  reject(ERRORS.TypedError(HardwareErrorCode.DeviceInitializeFailed));
                }, 3000);
              }),
            ]);
          } catch (e) {
            // ignore error because of device is not connected
            Log.log('catch Bluetooth error when device is restarting: ', e);
          }
        } else {
          const deviceDiff = await device.deviceConnector?.enumerate();
          const devicesDescriptor = deviceDiff?.descriptors ?? [];
          const { deviceList } = await DevicePool.getDevices(
            devicesDescriptor,
            device.originalDescriptor.id,
            { connectProtocol: device.originalDescriptor.protocolType }
          );
          if (deviceList.length === 1) {
            device.updateFromCache(deviceList[0]);
            await device.acquire();
            device.commands.disposed = false;
            device.getCommands().mainId = device.mainId ?? '';
          }
        }
        const typedCall = device.getCommands().typedCall.bind(device.getCommands());
        await typedCall('GetFeatures', 'Features', {});
        DevicePool.resetState();
        break;
      } catch (error) {
        console.error('Device reconnect failed: ', error);
        Log.error('Device reconnect failed:', error);
        await wait(1000);
      }
    }
  }
  return response;
};

const emmcFileWriteWithRetry = async (
  device: Device,
  filePath: string,
  chunkLength: number,
  offset: number,
  chunk: ArrayBuffer,
  overwrite: boolean,
  progress: number
) => {
  const writeFunc = async () => {
    const typedCall = device.getCommands().typedCall.bind(device.getCommands());
    // @ts-expect-error
    const writeRes = await typedCall('EmmcFileWrite', 'EmmcFile', {
      file: {
        path: filePath,
        len: chunkLength,
        offset,
        data: chunk,
      },
      overwrite,
      append: offset !== 0,
      ui_percentage: progress,
    });
    if (writeRes.type !== 'EmmcFile') {
      // @ts-expect-error
      if (writeRes.type === 'CallMethodError') {
        if (((writeRes as any).message.error ?? '').indexOf(SESSION_ERROR) > -1) {
          throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, SESSION_ERROR);
        }
      }
      throw ERRORS.TypedError(HardwareErrorCode.EmmcFileWriteFirmwareError, 'transfer data error');
    }
    return writeRes;
  };

  const originalIdentity = getOriginalUsbIdentity(device);
  let retryCount = 10;
  let needsUsbReconnect = false;
  while (retryCount > 0) {
    try {
      if (needsUsbReconnect) {
        const reconnectResult = await reconnectOriginalBootloaderUsbDevice(
          device,
          originalIdentity
        );
        if (reconnectResult === 'identity-mismatch') {
          throw ERRORS.TypedError(
            HardwareErrorCode.EmmcFileWriteFirmwareError,
            'Bootloader identity verification failed during USB recovery'
          );
        }
        if (reconnectResult !== 'reconnected') {
          throw ERRORS.TypedError(
            HardwareErrorCode.DeviceNotFound,
            'Original bootloader device not ready for reconnect'
          );
        }
        needsUsbReconnect = false;
        if (!(offset === 0 && overwrite)) {
          throw new EmmcRestartStagingError();
        }
      }
      const result = await writeFunc();
      return result;
    } catch (error) {
      if (error instanceof EmmcRestartStagingError) {
        throw error;
      }
      Log.error(`emmcWrite error: `, error);
      if (
        error?.errorCode === HardwareErrorCode.DeviceInterruptedFromOutside ||
        error?.errorCode === HardwareErrorCode.DeviceInterruptedFromUser ||
        error?.message === 'Bootloader identity verification failed during USB recovery'
      ) {
        throw error;
      }
      retryCount--;
      if (retryCount === 0) {
        throw ERRORS.TypedError(
          HardwareErrorCode.EmmcFileWriteFirmwareError,
          'transfer data error'
        );
      }
      const env = DataManager.getSettings('env');
      const commType = device?.originalDescriptor?.commType;
      if (commType ? isBleCommType(commType) : DataManager.isBleConnect(env)) {
        await wait(3000);
        await device.deviceConnector?.acquire(
          device.originalDescriptor.id,
          null,
          true,
          device.originalDescriptor.protocolType
        );
        await device.initialize();
      } else if (
        needsUsbReconnect ||
        isUsbLinkFailureError(error) ||
        Boolean(device.commands?.disposed)
      ) {
        needsUsbReconnect = true;
        let reconnectResult: BootloaderReconnectResult = 'not-found';
        try {
          reconnectResult = await reconnectOriginalBootloaderUsbDevice(device, originalIdentity);
        } catch (reconnectError) {
          Log.error('emmcWrite USB reconnect failed: ', reconnectError);
        }
        if (reconnectResult === 'identity-mismatch') {
          throw ERRORS.TypedError(
            HardwareErrorCode.EmmcFileWriteFirmwareError,
            'Bootloader identity verification failed during USB recovery'
          );
        }
        if (reconnectResult === 'reconnected') {
          needsUsbReconnect = false;
          // Only offset=0 with overwrite=true is idempotent in place; if a link failure
          // occurred on an append chunk (offset > 0), restart staging from offset 0 once
          // the original bootloader device has been re-acquired.
          if (!(offset === 0 && overwrite)) {
            throw new EmmcRestartStagingError();
          }
        }
      }
      await wait(3000);
    }
  }
};

const INIT_DATA_CHUNK_SIZE = 16 * 1024;

const processResourceRequest = async (
  typedCall: TypedCall,
  res: TypedResponseMessage<'ResourceRequest'> | TypedResponseMessage<'Success'>,
  data: ArrayBuffer
): Promise<Success> => {
  if (res.type === 'Success') {
    return res.message;
  }

  const { offset, data_length } = res.message;

  if (offset === undefined) {
    throw new Error('offset is undefined');
  }

  const payload = new Uint8Array(
    data.slice(offset, Math.min(offset + data_length, data.byteLength))
  );
  const digest = blake2s(payload);

  const resourceAckParams = {
    data_chunk: bytesToHex(payload),
    hash: bytesToHex(digest),
  };

  const response = await typedCall('ResourceAck', ['ResourceRequest', 'Success'], {
    ...resourceAckParams,
  });
  return processResourceRequest(typedCall, response, data);
};

// Fixed size
export const updateResource = async (
  typedCall: TypedCall,
  fileName: string,
  data: ArrayBuffer,
  onConfirmAfter?: () => void
) => {
  const chunk = new Uint8Array(data.slice(0, Math.min(INIT_DATA_CHUNK_SIZE, data.byteLength)));
  const digest = blake2s(chunk);

  const res = await typedCall('ResourceUpdate', ['ResourceRequest', 'Success'], {
    file_name: fileName,
    data_length: data.byteLength,
    initial_data_chunk: bytesToHex(chunk),
    hash: bytesToHex(digest),
  });

  onConfirmAfter?.();
  return processResourceRequest(typedCall, res, data);
};

export const updateResourceFromSource = async (
  typedCall: TypedCall,
  fileName: string,
  source: FirmwareByteSource,
  onConfirmAfter?: () => void
) => {
  const initialLength = Math.min(INIT_DATA_CHUNK_SIZE, source.size);
  const initialChunk = new Uint8Array(await source.readAt(0, initialLength));
  let response = await typedCall('ResourceUpdate', ['ResourceRequest', 'Success'], {
    file_name: fileName,
    data_length: source.size,
    initial_data_chunk: bytesToHex(initialChunk),
    hash: bytesToHex(blake2s(initialChunk)),
  });
  onConfirmAfter?.();

  while (response.type !== 'Success') {
    const { offset, data_length: dataLength } = response.message;
    if (
      !Number.isSafeInteger(offset) ||
      offset === undefined ||
      offset < 0 ||
      !Number.isSafeInteger(dataLength) ||
      dataLength === undefined ||
      dataLength <= 0 ||
      offset >= source.size
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        'Device requested an invalid firmware resource range'
      );
    }
    const chunkLength = Math.min(dataLength, source.size - offset);
    const chunk = new Uint8Array(await source.readAt(offset, chunkLength));
    response = await typedCall('ResourceAck', ['ResourceRequest', 'Success'], {
      data_chunk: bytesToHex(chunk),
      hash: bytesToHex(blake2s(chunk)),
    });
  }
  return response.message;
};

export const updateResourcesFromSources = async (
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  entries: ReadonlyArray<{ entryName: string; source: FirmwareByteSource }>
) => {
  postProgressTip(device, 'UpdateSysResource', postMessage);
  for (const [index, entry] of entries.entries()) {
    await updateResourceFromSource(typedCall, entry.entryName, entry.source);
    postProgressMessage(
      device,
      Math.floor(((index + 1) / entries.length) * 100),
      'installingFirmware',
      postMessage
    );
  }
  postProgressTip(device, 'UpdateSysResourceSuccess', postMessage);
  return true;
};

export const updateResources = async (
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  source: ArrayBuffer
) => {
  postProgressTip(device, 'UpdateSysResource', postMessage);

  const zipData = await JSZip.loadAsync(source);
  const files = Object.entries(zipData.files);

  let progress = 0;
  const stepProgress = 100 / files.length;

  for (const [fileName, file] of files) {
    const name = fileName.split('/').pop();
    if (!file.dir && fileName.indexOf('__MACOSX') === -1 && name) {
      const data = await file.async('arraybuffer');
      await updateResource(typedCall, name, data);
    }

    progress += stepProgress;
    postProgressMessage(device, Math.floor(progress), 'installingFirmware', postMessage);
  }

  postProgressMessage(device, 100, 'installingFirmware', postMessage);
  postProgressTip(device, 'UpdateSysResourceSuccess', postMessage);
  return true;
};

export const updateBootloader = async (
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  data: ArrayBuffer
) => {
  const source = await openFirmwareByteSource({ binary: data });
  if (!source) {
    throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'bootloader payload is empty');
  }
  try {
    return await updateBootloaderFromSource(typedCall, postMessage, device, source);
  } finally {
    await source.close();
  }
};

export const updateBootloaderFromSource = async (
  typedCall: TypedCall,
  postMessage: (message: CoreMessage) => void,
  device: Device,
  source: FirmwareByteSource
) => {
  postProgressTip(device, 'UpdateBootloader', postMessage);
  postProgressMessage(device, Math.floor(0), 'installingFirmware', postMessage);
  await updateResourceFromSource(typedCall, 'bootloader.bin', source, () => {
    postProcessingMessage('resource', postMessage);
  });
  postProgressMessage(device, Math.floor(100), 'installingFirmware', postMessage);
  postProgressTip(device, 'UpdateBootloaderSuccess', postMessage);
  return true;
};
