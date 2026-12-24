import { PermissionsAndroid, Platform } from 'react-native';
import { Buffer } from 'buffer';
import {
  BleErrorCode,
  BleManager as BlePlxManager,
  ConnectionPriority,
  ScanMode,
} from 'react-native-ble-plx';
import ByteBuffer from 'bytebuffer';
import transportModule, {
  type OneKeyDeviceInfoBase,
  type OneKeyMobileDeviceInfo,
  PROTOCOL_V1_MESSAGE_HEADER_SIZE,
  PROTOCOL_V2_BLE_FRAME_MAX_BYTES,
  PROTOCOL_V2_CHANNEL_BLE_UART,
  type ProtocolType,
  type ProtocolV2CallContext,
  ProtocolV2FrameAssembler,
  ProtocolV2LinkManager,
  TRANSPORT_EVENT,
  type TransportCallOptions,
  isProtocolV2HighThroughputCall,
  probeProtocolV2 as probeProtocolV2Helper,
  writeProtocolV2BleFrame,
} from '@onekeyfe/hd-transport';
import {
  ERRORS,
  HardwareErrorCode,
  createDeferred,
  isLegacyProtocolV1BleName,
  isOnekeyBluetoothDevice,
  normalizeBleConnectId,
  parseOnekeyBleColorCode,
} from '@onekeyfe/hd-shared';

import {
  getBondedDevices,
  getConnectedDeviceIds,
  onDeviceBondState,
  pairDevice,
} from './BleManager';
import {
  hasWritableCapability,
  resolveProtocolV2PacketCapacity,
  shouldRefreshNegotiatedMtu,
  shouldWriteProtocolV2WithResponse,
} from './bleStrategy';
import { subscribeBleOn } from './subscribeBleOn';
import {
  ANDROID_PACKET_LENGTH,
  ANDROID_PROTOCOL_V2_PACKET_LENGTH,
  IOS_PACKET_LENGTH,
  IOS_PROTOCOL_V2_PACKET_LENGTH,
  getBluetoothServiceUuids,
  getInfosForServiceUuid,
  isSameBleUuid,
} from './constants';
import { isNativeBleDisconnectError, toBleDisconnectHardwareError } from './bleNativeDisconnect';
import { isIosPeerRemovedPairingInformation, toIosStaleBondError } from './bleIosBond';
import { isHeaderChunk } from './utils/validateNotify';
import BleTransport from './BleTransport';
import timer from './utils/timer';
import { bleLogger, setBleLogger } from './logger';

import type { Deferred } from '@onekeyfe/hd-shared';
import type { BleError, Characteristic, Device, Subscription } from 'react-native-ble-plx';
import type EventEmitter from 'events';
import type { BleAcquireInput, TransportOptions } from './types';

type FirmwareInstallBleAcquireInput = BleAcquireInput & {
  /**
   * Reuse the already-verified protocol after an expected firmware-install
   * disconnect. The install loader accepts status requests but may not answer
   * the generic protocol probe used by a normal acquire.
   */
  skipProtocolProbe?: boolean;
};

const transport: typeof transportModule =
  (transportModule as typeof transportModule & { default?: typeof transportModule }).default ??
  transportModule;
const { check, ProtocolV1, parseTransportConfigure } = transport;

const Log = bleLogger;

const canonicalizeRnBleId = (id: string): string => normalizeBleConnectId(id, 'upper');

const transportCache: Record<string, BleTransport> = {};
// ble-plx shares one manager across transport instances in this JS runtime.
let bleManagerResetPromise: Promise<void> | undefined;
const FIRMWARE_UPLOAD_WRITE_BURST_SIZE = Platform.OS === 'ios' ? 4 : 5;
const FIRMWARE_UPLOAD_WRITE_PAUSE_MS = Platform.OS === 'ios' ? 8 : 10;
const FIRMWARE_UPLOAD_WRITE_FLUSH_DELAY_MS = Platform.OS === 'ios' ? 24 : 30;
const FIRMWARE_UPLOAD_WRITE_MAX_RETRIES = 8;
const ANDROID_FIRMWARE_UPLOAD_PACKET_LENGTH = 192;
const FIRMWARE_UPLOAD_WRITE_PACKET_CAPACITY =
  Platform.OS === 'ios' ? IOS_PACKET_LENGTH : ANDROID_FIRMWARE_UPLOAD_PACKET_LENGTH;
const ANDROID_GATT_CONGESTED_STATUS = 143;

type FirmwareUploadWriteRetryType = 'congested';
type ResolvedBleCharacteristics = {
  writeCharacteristic: Characteristic;
  notifyCharacteristic: Characteristic;
};

const isAsciiWhitespace = (code: number) =>
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0b ||
  code === 0x0c ||
  code === 0x0d ||
  code === 0x20;

const hasGattCongestedStatus = (text: string) => {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const statusIndex = text.indexOf('status', searchFrom);
    if (statusIndex < 0) return false;

    let cursor = statusIndex + 'status'.length;
    while (cursor < text.length && isAsciiWhitespace(text.charCodeAt(cursor))) cursor += 1;
    if (text[cursor] === ':' || text[cursor] === '=') {
      cursor += 1;
      while (cursor < text.length && isAsciiWhitespace(text.charCodeAt(cursor))) cursor += 1;
    }
    if (text.startsWith(String(ANDROID_GATT_CONGESTED_STATUS), cursor)) return true;

    searchFrom = statusIndex + 'status'.length;
  }
  return false;
};

const delay = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });

/**
 * Android createBond() can transiently refuse to start (returns
 * { bonded: false, bonding: false }) right after the host removed a pairing while
 * the peripheral is between advertisements. Bounded retries give the stack a
 * chance to see the device again before we surface an error. This happens before
 * GATT, so no side-effecting command is ever replayed.
 */
const ANDROID_BOND_ATTEMPTS = 3;
const ANDROID_BOND_RETRY_DELAY_MS = 300;

/**
 * BluetoothDevice#getAddress() and ble-plx ids are the same MAC but the exact
 * separators/case vary across Android builds. Compare against the authoritative
 * bonded list with separators stripped and case normalized.
 */
const normalizeBleMac = (id?: string | null): string =>
  (id ?? '').replace(/[\s:-]/g, '').toUpperCase();

/** Whether the Android system bonded-device list already contains this address. */
const findBondedDevice = async (macAddress: string): Promise<boolean> => {
  const target = normalizeBleMac(macAddress);
  if (!target) return false;
  const bonded = await getBondedDevices();
  return bonded.some(device => normalizeBleMac(device.id) === target);
};

export const getFirmwareUploadWriteRetryType = (
  error: unknown
): FirmwareUploadWriteRetryType | null => {
  if (!error || typeof error !== 'object') return null;
  const bleWriteError = error as {
    androidErrorCode?: unknown;
    status?: unknown;
    errorCode?: unknown;
    reason?: unknown;
    message?: unknown;
    name?: unknown;
  };

  if (
    bleWriteError.androidErrorCode === ANDROID_GATT_CONGESTED_STATUS ||
    bleWriteError.status === ANDROID_GATT_CONGESTED_STATUS
  ) {
    return 'congested';
  }

  const text = [bleWriteError.reason, bleWriteError.message, bleWriteError.name]
    .filter(value => typeof value === 'string')
    .join(' ');
  return text.includes('GATT_CONGESTED') || hasGattCongestedStatus(text) ? 'congested' : null;
};

const resolveFirmwareUploadRetryDelay = (attempt: number, baseDelayMs = 200, maxDelayMs = 1200) =>
  Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
const PROTOCOL_PROBE_TIMEOUT_MS = 3000;
const PROTOCOL_V2_PROBE_TIMEOUT_MS = 10_000;
/**
 * Per-packet write budget. iOS only resolves writeWithoutResponse once CoreBluetooth
 * reports the peripheral ready again; a peripheral wedged by its own firmware reboot
 * stops reporting ready while staying connected, so the write promise never settles.
 * Response timeouts cannot cover that — they are armed after the writes complete —
 * and an unbounded write leaves the whole transport unusable until the process dies.
 * A healthy packet completes in milliseconds, so this only fires on a dead link.
 */
export const BLE_WRITE_PACKET_TIMEOUT_MS = 10_000;
/**
 * Post-write response timeout for a forceRun Initialize/Cancel that superseded
 * an in-flight V1 call when the caller did not specify timeoutMs. Armed only
 * after the GATT write completes so slow writes stay under the 10s write watchdog.
 */
export const FORCE_RUN_CANCEL_RESPONSE_TIMEOUT_MS = 5_000;
export const BLE_NATIVE_TEARDOWN_TIMEOUT_MS = 3_000;
const WEDGED_WRITE_MESSAGE = 'BLE write timeout after';
const isWedgedWriteError = (error: unknown): boolean =>
  (error as { errorCode?: unknown })?.errorCode === HardwareErrorCode.BleWriteCharacteristicError &&
  typeof (error as { message?: unknown })?.message === 'string' &&
  (error as { message: string }).message.startsWith(WEDGED_WRITE_MESSAGE);
const createWedgedWriteError = () =>
  ERRORS.TypedError(
    HardwareErrorCode.BleWriteCharacteristicError,
    `${WEDGED_WRITE_MESSAGE} ${BLE_WRITE_PACKET_TIMEOUT_MS}ms`
  );
const shouldRethrowProtocolProbeError = (error: unknown): boolean => {
  const code = (error as { errorCode?: unknown })?.errorCode;
  // Bonding and GATT failures are not evidence of a protocol mismatch. Preserve
  // them instead of probing another protocol on an unusable connection.
  // Native PLX disconnects (errorCode 201 / iOS 7, or the unstructured
  // "was disconnected" fallback) must match before Protocol V2 probing.
  return (
    isNativeBleDisconnectError(error) ||
    code === HardwareErrorCode.TransportCallInProgress ||
    code === HardwareErrorCode.BleDeviceNotBonded ||
    code === HardwareErrorCode.BleDeviceBondError ||
    code === HardwareErrorCode.BleDeviceBondedCanceled ||
    code === HardwareErrorCode.BlePeerRemovedPairingInformation ||
    code === HardwareErrorCode.BleDeviceDisconnected ||
    code === HardwareErrorCode.BleBondInvalid ||
    code === HardwareErrorCode.BleCharacteristicNotifyError ||
    code === HardwareErrorCode.BleCharacteristicNotifyChangeFailure ||
    code === HardwareErrorCode.BleWriteCharacteristicError
  );
};
/** Consecutive wedged writes on one device before the BLE manager itself is recreated. */
export const BLE_WRITE_TIMEOUT_MANAGER_RESET_THRESHOLD = 2;
const DEVICE_SCAN_TIMEOUT_MS = 3000;
const IOS_NOTIFY_READY_DELAY_MS = 150;
const ANDROID_NOTIFY_READY_DELAY_MS = 300;
export type ProtocolV2BleTuning = {
  iosPacketLength?: number;
  androidPacketLength?: number;
  /**
   * Write each multi-packet high-throughput frame with one native call when the native
   * BLE module supports it. Defaults to true; false keeps the per-packet JS write loop.
   */
  nativeFrameWrite?: boolean;
  /**
   * Android CONNECTION_PRIORITY_HIGH around Protocol V2 high-throughput calls. 'auto' (the
   * default) requests it below Android 17 only; true or false forces it on every version.
   */
  androidHighConnectionPriority?: boolean | 'auto';
};

type ResolvedProtocolV2BleTuning = Required<ProtocolV2BleTuning>;

const DEFAULT_PROTOCOL_V2_BLE_TUNING: ResolvedProtocolV2BleTuning = {
  iosPacketLength: IOS_PROTOCOL_V2_PACKET_LENGTH,
  androidPacketLength: ANDROID_PROTOCOL_V2_PACKET_LENGTH,
  nativeFrameWrite: true,
  androidHighConnectionPriority: 'auto',
};

let protocolV2BleTuning: ResolvedProtocolV2BleTuning = { ...DEFAULT_PROTOCOL_V2_BLE_TUNING };

const normalizePositiveInteger = (value: unknown, fallback: number) => {
  const normalized = Number(value);
  if (!Number.isFinite(normalized) || normalized <= 0) return fallback;
  return Math.floor(normalized);
};

export function configureProtocolV2BleTuning(tuning: ProtocolV2BleTuning = {}) {
  protocolV2BleTuning = {
    iosPacketLength: normalizePositiveInteger(
      tuning.iosPacketLength,
      protocolV2BleTuning.iosPacketLength
    ),
    androidPacketLength: normalizePositiveInteger(
      tuning.androidPacketLength,
      protocolV2BleTuning.androidPacketLength
    ),
    nativeFrameWrite:
      typeof tuning.nativeFrameWrite === 'boolean'
        ? tuning.nativeFrameWrite
        : protocolV2BleTuning.nativeFrameWrite,
    androidHighConnectionPriority:
      typeof tuning.androidHighConnectionPriority === 'boolean' ||
      tuning.androidHighConnectionPriority === 'auto'
        ? tuning.androidHighConnectionPriority
        : protocolV2BleTuning.androidHighConnectionPriority,
  };
  Log?.debug('[ReactNativeBleTransport] BLE tuning configured', protocolV2BleTuning);
}

export function resetProtocolV2BleTuning() {
  protocolV2BleTuning = { ...DEFAULT_PROTOCOL_V2_BLE_TUNING };
  Log?.debug('[ReactNativeBleTransport] BLE tuning reset', protocolV2BleTuning);
}

export function getProtocolV2BleTuning() {
  return { ...protocolV2BleTuning };
}

/**
 * Optional frame-write extension of the App's patched react-native-ble-plx. The SDK depends on
 * the unpatched release, so the shape is declared here and probed at runtime.
 */
type ProtocolV2NativeFrameWriteExtension = {
  isWriteCharacteristicWithoutResponseFrameSupported?: () => boolean;
  writeCharacteristicWithoutResponseFrame?: (
    characteristicIdentifier: number,
    base64Frame: string,
    packetSize: number,
    transactionId: string
  ) => Promise<void>;
};

type ProtocolV2NativeFrameWriter = BlePlxManager & Required<ProtocolV2NativeFrameWriteExtension>;

type ActiveProtocolV2FrameWrite = {
  generation: number;
  cancel: (error: Error) => void;
};

/**
 * A newer JS bundle can run on an older native binary that ships the JS wrapper without the
 * native method, so support comes from the wrapper's native check, never from its presence.
 */
const getProtocolV2NativeFrameWriter = (
  manager: BlePlxManager | undefined
): ProtocolV2NativeFrameWriter | undefined => {
  const candidate = manager as (BlePlxManager & ProtocolV2NativeFrameWriteExtension) | undefined;
  if (!candidate || typeof candidate.writeCharacteristicWithoutResponseFrame !== 'function') {
    return undefined;
  }
  try {
    return candidate.isWriteCharacteristicWithoutResponseFrameSupported?.() === true
      ? (candidate as ProtocolV2NativeFrameWriter)
      : undefined;
  } catch {
    return undefined;
  }
};

const getNativeBleErrorReason = (error: unknown): string | undefined => {
  const { reason, message } = (error ?? {}) as { reason?: unknown; message?: unknown };
  if (typeof reason === 'string' && reason) return reason;
  return typeof message === 'string' && message ? message : undefined;
};

type ProtocolV2FrameWriteMode = 'native-frame' | 'per-packet';

const nowMs = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

const roundMs = (ms: number) => Math.round(ms * 10) / 10;

/** Upper bounds of the per-packet write histogram buckets; the last bucket is open. */
const FILE_WRITE_PACKET_HISTOGRAM_BOUNDS_MS = [1, 2, 3, 5, 8];

const createDurationStats = () => {
  let total = 0;
  let count = 0;
  let max = 0;
  return {
    add(ms: number) {
      total += ms;
      count += 1;
      max = Math.max(max, ms);
    },
    summarize: () => ({
      total: roundMs(total),
      avg: count ? roundMs(total / count) : 0,
      max: roundMs(max),
    }),
  };
};

/** Scalar-only timing of one pipelined FilesystemFileWrite call. */
const createProtocolV2FileWritePerf = () => {
  const startedAt = nowMs();
  let nativeFrames = 0;
  let frames = 0;
  let packets = 0;
  let frameBytes = 0;
  const write = createDurationStats();
  const readWait = createDurationStats();
  const packet = createDurationStats();
  const packetHistogram = Array.from(
    { length: FILE_WRITE_PACKET_HISTOGRAM_BOUNDS_MS.length + 1 },
    () => 0
  );

  return {
    /** Called before each frame write so a frame that fails still reports its mode. */
    startFrame(mode: ProtocolV2FrameWriteMode) {
      if (mode === 'native-frame') nativeFrames += 1;
    },
    recordFrame(bytes: number, framePackets: number, elapsedMs: number) {
      frames += 1;
      packets += framePackets;
      frameBytes += bytes;
      write.add(elapsedMs);
    },
    recordPacket(elapsedMs: number) {
      packet.add(elapsedMs);
      const bucket = FILE_WRITE_PACKET_HISTOGRAM_BOUNDS_MS.findIndex(bound => elapsedMs < bound);
      packetHistogram[bucket < 0 ? packetHistogram.length - 1 : bucket] += 1;
    },
    recordReadWait(elapsedMs: number) {
      readWait.add(elapsedMs);
    },
    summarize(ok: boolean) {
      const mode: ProtocolV2FrameWriteMode = nativeFrames > 0 ? 'native-frame' : 'per-packet';
      const packetStats = packet.summarize();
      return {
        platform: Platform.OS,
        mode,
        ok,
        frames,
        packets,
        frameBytes,
        elapsedMs: roundMs(nowMs() - startedAt),
        writeMs: write.summarize(),
        readWaitMs: readWait.summarize(),
        ...(mode === 'per-packet'
          ? { packetMs: { avg: packetStats.avg, max: packetStats.max, hist: [...packetHistogram] } }
          : {}),
      };
    },
  };
};

type ProtocolV2FileWritePerf = ReturnType<typeof createProtocolV2FileWritePerf>;

function getDeviceDisplayName(device?: Device | null) {
  return device?.name || device?.localName || null;
}

// The color is only in the primary advertisement, and the name only in the scan
// response, so the callback a scan keeps may not carry it. A connected device stops
// advertising. Keep the last valid color per device for the life of the process.
// iOS reports connected peripherals with lowercased ids, so key case-insensitively.
const bleColorCodesById = new Map<string, string>();

function getManufacturerDataLength(device?: Device | null) {
  return device?.manufacturerData ? Buffer.from(device.manufacturerData, 'base64').length : 0;
}

function rememberBleColorCode(device?: Device | null) {
  if (!device?.id || !device.manufacturerData) return;
  const colorCode = parseOnekeyBleColorCode(Buffer.from(device.manufacturerData, 'base64'));
  const key = canonicalizeRnBleId(device.id).toLowerCase();
  if (colorCode && bleColorCodesById.get(key) !== colorCode) {
    bleColorCodesById.set(key, colorCode);
    Log?.debug('[ReactNativeBleTransport] BLE color code', {
      deviceId: canonicalizeRnBleId(device.id),
      bleColorCode: colorCode,
    });
  }
}

function withBleColorCode(device: IOneKeyDevice): IOneKeyDevice {
  const bleColorCode = bleColorCodesById.get(canonicalizeRnBleId(device.id).toLowerCase());
  return bleColorCode ? ({ ...device, bleColorCode } as IOneKeyDevice) : device;
}

const IOS_REQUEST_MTU = 247;
const ANDROID_REQUEST_MTU = 517;
const ANDROID_HIGH_PRIORITY_IDLE_MS = 1000;
/**
 * Android 17 maps CONNECTION_PRIORITY_HIGH to 11.25-15 ms with peripheral latency 1. OneKey BLE
 * firmware accepts any latency at its 15 ms interval, and latency 1 roughly halves Protocol V2
 * FileWrite throughput. BLE 1.0.23 requests 15 ms with latency 0 by itself; older BLE firmware
 * asks for 15-30 ms or nothing and has not been measured on Android 17 without HIGH.
 */
const ANDROID_HIGH_PRIORITY_PERIPHERAL_LATENCY_API_LEVEL = 37;

const shouldRequestAndroidHighConnectionPriority = () => {
  if (Platform.OS !== 'android') return false;
  const { androidHighConnectionPriority } = protocolV2BleTuning;
  if (typeof androidHighConnectionPriority === 'boolean') return androidHighConnectionPriority;
  const apiLevel = Number(Platform.Version);
  // Unknown versions keep the long-standing HIGH request.
  return (
    !Number.isFinite(apiLevel) || apiLevel < ANDROID_HIGH_PRIORITY_PERIPHERAL_LATENCY_API_LEVEL
  );
};

const getRequestedBleMtu = () =>
  Platform.OS === 'android' ? ANDROID_REQUEST_MTU : IOS_REQUEST_MTU;

const BLE_NATIVE_CONNECT_TIMEOUT_MS = 3000;
const BLE_MTU_REQUEST_TIMEOUT_MS = BLE_NATIVE_CONNECT_TIMEOUT_MS;

const connectOptions: Record<string, unknown> = {
  requestMTU: getRequestedBleMtu(),
  timeout: BLE_NATIVE_CONNECT_TIMEOUT_MS,
  refreshGatt: 'OnConnected',
};

/** Connect options without requestMTU: the iOS fallback and every bare Android connect. */
const fallbackConnectOptions: Record<string, unknown> = {
  timeout: BLE_NATIVE_CONNECT_TIMEOUT_MS,
};

/**
 * Android never requests the MTU inside the native connect budget: refreshGatt makes the stack
 * rediscover first, and a budget that expires with the MTU request unsent parks every later MTU
 * request on that LE link. refreshGatt itself is only added after a firmware install or a
 * stale-table symptom, and discovery finishes before the MTU exchange.
 */
const androidRefreshGattConnectOptions: Record<string, unknown> = {
  timeout: BLE_NATIVE_CONNECT_TIMEOUT_MS,
  refreshGatt: 'OnConnected',
};

/**
 * With no cached GATT table the stack runs its own discovery (up to ~8s) before the MTU
 * exchange, so the bound sits above that; a stuck exchange never completes.
 */
export const ANDROID_MTU_EXCHANGE_TIMEOUT_MS = 12_000;

/**
 * Android keeps an LE link, with per-link ATT state such as a pending MTU exchange, for its
 * 4s GATT link idle timer after the last client closes; a reconnect inside it reuses the link.
 */
export const ANDROID_LINK_DROP_QUIET_MS = 5000;
const ANDROID_LINK_DROP_POLL_MS = 250;

/**
 * Android cannot use a link at the default 23-byte ATT MTU: Protocol V1 writes 192-byte
 * packets regardless, and a Pro 2 sends only the first ATT_MTU-3 bytes of a V2 reply.
 * An unknown MTU is not treated as default.
 */
const isKnownDefaultMtu = (mtu: unknown): boolean =>
  typeof mtu === 'number' && Number.isFinite(mtu) && mtu <= 23;

/** Discovery found no OneKey service, or a characteristic of the wrong shape: the cached GATT table may be stale. */
const isMissingGattShapeError = (error: unknown): boolean => {
  const code = (error as { errorCode?: unknown })?.errorCode;
  const message = (error as { message?: unknown })?.message;
  return (
    code === HardwareErrorCode.BleServiceNotFound ||
    code === HardwareErrorCode.BleCharacteristicNotFound ||
    (typeof message === 'string' &&
      (message.includes('BLECharacteristicNotFound') ||
        message.includes('BLECharacteristicNotWritable') ||
        message.includes('BLECharacteristicNotNotifiable')))
  );
};
const isStaleGattTableNotifyReason = (reason: string | null | undefined): boolean =>
  !!reason &&
  (reason.includes('Cannot write client characteristic config descriptor') ||
    reason.includes('Cannot find client characteristic config descriptor') || // pro firmware 2.3.0 upgrade
    reason.includes('The handle is invalid') ||
    reason.includes('Writing is not permitted')); // pro firmware 2.3.4 upgrade

/**
 * JS backstop for connect. The native adapter applies its own 3s budget, but it
 * schedules that timeout on its serial queue, so a busy queue (e.g. right after a
 * firmware install tears the link down) can leave the promise unsettled — observed
 * blocking a reconnect for 61s until the app-level timeout. Healthy connects finish
 * inside the native budget, so this only fires when the native timeout did not.
 */
export const BLE_CONNECT_TIMEOUT_MS = BLE_NATIVE_CONNECT_TIMEOUT_MS * 2 + 2000;
/**
 * iOS names a bond the device no longer holds only by failing the connect, and
 * on some phones that takes a little longer than the native budget: the
 * attempt is cancelled first, the answer is lost, and two such timeouts reset
 * the BLE manager and end as a connect timeout. A device that was just seen
 * advertising is present, so its connect gets the time iOS needs. Without that
 * sighting the budget stays short, because an absent device never answers.
 */
export const IOS_PRESENT_DEVICE_CONNECT_TIMEOUT_MS = 8000;
/** How recent a sighting must be to show that the device is present. */
export const IOS_PRESENT_DEVICE_WINDOW_MS = 15_000;
export const IOS_PRESENT_DEVICE_CONNECT_BACKSTOP_MS =
  IOS_PRESENT_DEVICE_CONNECT_TIMEOUT_MS + (BLE_CONNECT_TIMEOUT_MS - BLE_NATIVE_CONNECT_TIMEOUT_MS);
/**
 * Service discovery and characteristic resolution run after connect() succeeds, but
 * CoreBluetooth schedules them on the same serial queue. If that queue is wedged by a
 * device reboot, these calls can remain pending forever unless they have their own
 * budget.
 */
export const BLE_GATT_SETUP_TIMEOUT_MS = 10_000;
/**
 * How many times a known device may fail its own protocol before we probe the others
 * again. Reconnect polling during a device reboot repeats this every few seconds, and
 * probing Protocol V2 costs a 10s Ping timeout, so paying it on every attempt for a
 * device we just spoke V1 to dominates the wait. A firmware update can legitimately
 * change a device's protocol, so the shortcut has to expire rather than stick.
 */
export const PROTOCOL_REPROBE_FALLBACK_ATTEMPTS = 3;
/** BLE setup timeouts since the last successful setup before the manager is recreated. */
export const BLE_CONNECT_TIMEOUT_MANAGER_RESET_THRESHOLD = 2;
const CONNECT_TIMEOUT_MESSAGE = 'BLE connect timeout after';
export const BLE_SETUP_WEDGED_MESSAGE = 'BLE setup wedged repeatedly';
const isConnectTimeoutError = (error: unknown): boolean =>
  (error as { errorCode?: unknown })?.errorCode === HardwareErrorCode.BleConnectedError &&
  typeof (error as { message?: unknown })?.message === 'string' &&
  (error as { message: string }).message.startsWith(CONNECT_TIMEOUT_MESSAGE);
const isWedgedBleSetupError = (error: unknown): boolean =>
  (error as { errorCode?: unknown })?.errorCode === HardwareErrorCode.PollingTimeout &&
  typeof (error as { message?: unknown })?.message === 'string' &&
  (error as { message: string }).message.startsWith(BLE_SETUP_WEDGED_MESSAGE);
const shouldRethrowBleSetupError = (error: unknown): boolean =>
  isConnectTimeoutError(error) || isWedgedBleSetupError(error);
const isNativeOperationTimeoutError = (error: unknown): boolean =>
  (error as { errorCode?: unknown })?.errorCode === BleErrorCode.OperationTimedOut;
const isMtuOrCancelledConnectError = (error: unknown): boolean => {
  const errorCode = (error as { errorCode?: unknown })?.errorCode;
  return (
    errorCode === BleErrorCode.DeviceMTUChangeFailed ||
    errorCode === BleErrorCode.OperationCancelled
  );
};

type NegotiatedMtuResult = { device: Device; timedOut: boolean };

export type IOneKeyDevice = OneKeyDeviceInfoBase &
  Device &
  Pick<OneKeyMobileDeviceInfo, 'bleColorCode'>;

const tryToGetConfiguration = (device: Device) => {
  if (!device || !device.serviceUUIDs) return null;
  const serviceUUID = device.serviceUUIDs.find(uuid => getInfosForServiceUuid(uuid, 'classic'));
  if (!serviceUUID) return null;
  const infos = getInfosForServiceUuid(serviceUUID, 'classic');
  if (!infos) return null;
  return infos;
};

const requestNegotiatedMtu = async (
  device: Device,
  stage: 'connected' | 'highThroughput',
  attempt: number,
  cancelTransaction?: (transactionId: string) => Promise<void> | void
): Promise<NegotiatedMtuResult> => {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return { device, timedOut: false };

  const transactionId = `${device.id}:mtu:${stage}:${attempt}:${Date.now()}`;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    // iOS ignores the requested value but react-native-ble-plx returns a fresh
    // Device snapshot whose MTU is derived from CoreBluetooth's maximum write length.
    const request = device.requestMTU(getRequestedBleMtu(), transactionId);
    // The timeout race may settle before the native request does. Attach a
    // rejection handler so a late native cancellation cannot become an
    // unhandled rejection after we continue with the current MTU.
    request.catch(() => undefined);
    const mtuDevice = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error(`BLE MTU request timeout after ${BLE_MTU_REQUEST_TIMEOUT_MS}ms`));
        }, BLE_MTU_REQUEST_TIMEOUT_MS);
      }),
    ]);
    return { device: mtuDevice, timedOut: false };
  } catch (error) {
    if (timedOut && cancelTransaction) {
      try {
        Promise.resolve(cancelTransaction(transactionId)).catch(cancelError => {
          Log?.debug('[ReactNativeBleTransport] MTU cancellation failed', {
            platform: Platform.OS,
            stage,
            attempt,
            error: cancelError instanceof Error ? cancelError.message : String(cancelError),
          });
        });
      } catch (cancelError) {
        Log?.debug('[ReactNativeBleTransport] MTU cancellation failed', {
          platform: Platform.OS,
          stage,
          attempt,
          error: cancelError instanceof Error ? cancelError.message : String(cancelError),
        });
      }
    }
    Log?.debug('[ReactNativeBleTransport] MTU refresh failed, continuing with current value', {
      platform: Platform.OS,
      stage,
      attempt,
      actual: device.mtu,
      timedOut,
      error: error instanceof Error ? error.message : String(error),
    });
    return { device, timedOut };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

const resolveNegotiatedMtu = (
  device: Device,
  cancelTransaction?: (transactionId: string) => Promise<void> | void
): Promise<NegotiatedMtuResult> =>
  shouldRefreshNegotiatedMtu(device.mtu)
    ? requestNegotiatedMtu(device, 'connected', 0, cancelTransaction)
    : Promise.resolve({ device, timedOut: false });

type IOBleErrorRemap = Error | BleError | null | undefined;

function remapError(error: IOBleErrorRemap) {
  // iOS can name the lost bond on the connect itself; that is the signal the
  // App's re-pair dialog is keyed on, not a generic connect failure.
  if (Platform.OS === 'ios' && isIosPeerRemovedPairingInformation(error)) {
    throw toIosStaleBondError(error);
  }
  if (isNativeBleDisconnectError(error)) {
    throw toBleDisconnectHardwareError(error);
  }

  if (error instanceof Error && error.message?.includes('not found')) {
    throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
  }

  // @ts-expect-error
  throw ERRORS.TypedError(HardwareErrorCode.BleConnectedError, error.reason ?? error);
}

export default class ReactNativeBleTransport {
  blePlxManager: BlePlxManager | undefined;

  _messages: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  _messagesV2: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  private protocolV2SchemaConfiguration: string | undefined;

  name = 'ReactNativeBleTransport';

  configured = false;

  stopped = false;

  private readonly activeBondControllers = new Map<string, Set<AbortController>>();

  /** When a scan last saw each device on iOS; a fresh sighting earns one longer connect. */
  private iosLastAdvertisedAt = new Map<string, number>();

  scanTimeout = DEVICE_SCAN_TIMEOUT_MS;

  runPromise: Deferred<any> | null = null;

  private runPromiseDeviceId: string | null = null;

  emitter?: EventEmitter;

  firmwareUploadWriteRecoveryIds = new Set<string>();

  /** Per-device protocol type detected by active wire-level probe after connect. */
  private deviceProtocol: Map<string, ProtocolType> = new Map();

  /**
   * Protocol a probe is currently trying, before the device has confirmed it. Calls
   * must route with it, but acquire() must not treat it as a detected protocol: a
   * probe that never answers would otherwise leave the reuse fast path handing out a
   * transport that was never validated.
   */
  private probingProtocols: Map<string, ProtocolType> = new Map();

  /** Consecutive write timeouts per device; reset by any write that completes. */
  private writeTimeoutCounts: Map<string, number> = new Map();

  /** BLE setup timeouts per device since the last complete characteristic resolution. */
  private connectionSetupTimeoutCounts: Map<string, number> = new Map();

  private deviceProtocolHints: Map<string, ProtocolType> = new Map();

  /** Protocol this device actually answered on, kept across reconnects of one session. */
  private sessionProtocols: Map<string, ProtocolType> = new Map();

  /** Endpoints that answered a V2 probe in this transport lifetime. Survives disconnect. */
  private confirmedProtocolV2 = new Set<string>();

  /** Consecutive detections that failed while trusting sessionProtocols. */
  private protocolReprobeFailures: Map<string, number> = new Map();

  /** Endpoints whose last detection got no answer; 'woken' once their Initialize wake is spent. */
  private silentDetections = new Map<string, 'silent' | 'woken'>();

  private lastV1ProbeFailedWithoutTimeout: Set<string> = new Set();

  /** Errors created from BleErrorCode.OperationStartFailed (native write never started). */
  private unstartedWriteErrors = new WeakSet<Error>();

  /** Native monitor link-timeout errors (distinct from protocol probe response deadlines). */
  private monitorTimeoutErrors = new WeakSet<Error>();

  /** Android endpoints whose cached GATT table is suspect; the next connect refreshes it. */
  private androidGattCacheRefreshes = new Set<string>();

  /**
   * Android MACs this transport has observed bonded (from the bonded list, a
   * successful pairDevice, or a completed onDeviceBondState). Used to distinguish
   * "previously paired but the host no longer holds a bond" (re-pair) from
   * "never paired" (plain not-bonded) when createBond() cannot be restarted.
   */
  private knownBondedDevices = new Set<string>();

  private protocolV2Assemblers: Map<string, ProtocolV2FrameAssembler> = new Map();

  private protocolV2FrameQueues: Map<string, Uint8Array[]> = new Map();

  private protocolV2FramePromises: Map<string, Deferred<Uint8Array>> = new Map();

  private protocolV2Links = new ProtocolV2LinkManager<string>({
    getSchemas: () => {
      if (!this._messages || !this._messagesV2) {
        throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
      }
      return {
        protocolV1: this._messages,
        protocolV2: this._messagesV2,
      };
    },
    classifyError: () => 'link-fatal',
    normalizeKey: uuid => normalizeBleConnectId(uuid, 'lower'),
    onLinkInvalidated: async (rawUuid, reason) => {
      const uuid = canonicalizeRnBleId(rawUuid);
      this.protocolV2Assemblers.get(uuid)?.reset();
      this.rejectProtocolV2Frames(uuid, new Error(reason));
      Log?.debug('[ReactNativeBleTransport] Protocol V2 link invalidated:', uuid, reason);
      if (reason.startsWith('Protocol V2 link-fatal error:')) {
        if (this.probingProtocols.get(uuid) !== 'V2') {
          const transport = transportCache[uuid];
          try {
            this.emitDeviceDisconnect(uuid, transport?.device?.name, transport?.monitorToken);
          } catch {
            Log?.error('[ReactNativeBleTransport] Protocol V2 disconnect listener failed');
          }
        }
        await this.releaseNative(uuid, true);
      }
    },
  });

  private monitorTokens: Map<string, number> = new Map();

  private disconnectEventTokens: Map<string, number> = new Map();

  private protocolV2HighVolumeLogSignatures: Map<string, Set<string>> = new Map();

  private androidHighPriorityDevices: Set<string> = new Set();

  private androidPriorityResetTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  /** In-flight native frame write per device; Protocol V2 writes are serialized per device. */
  private protocolV2FrameWrites: Map<string, ActiveProtocolV2FrameWrite> = new Map();

  private protocolV2FrameWriteCounter = 0;

  private protocolV2FileWritePerfs: Map<string, ProtocolV2FileWritePerf> = new Map();

  private nextMonitorToken = 1;

  /** Serializes transport lifecycle changes for the same physical device. */
  private lifecycleOperations: Map<string, Promise<void>> = new Map();

  private stopPromise?: Promise<void>;

  private scanCleanups = new Set<() => Promise<void>>();

  constructor(options: TransportOptions) {
    this.scanTimeout = options.scanTimeout ?? DEVICE_SCAN_TIMEOUT_MS;
  }

  init(logger: any, emitter: EventEmitter) {
    setBleLogger(logger);
    this.emitter = emitter;
  }

  configure(signedData: any) {
    const messages = parseTransportConfigure(signedData);
    this.configured = true;
    this._messages = messages;
  }

  configureProtocolV2(signedData: any) {
    const configuration = typeof signedData === 'string' ? signedData : JSON.stringify(signedData);
    if (this.protocolV2SchemaConfiguration === configuration) {
      return;
    }

    const isReconfiguration = this.protocolV2SchemaConfiguration !== undefined;
    this._messagesV2 = parseTransportConfigure(signedData);
    this.protocolV2SchemaConfiguration = configuration;
    if (isReconfiguration) {
      this.protocolV2Links
        .invalidateAllLinks('Protocol V2 schema reconfigured')
        .catch(error => Log?.debug('Protocol V2 schema link cleanup failed:', error));
    }
  }

  listen() {
    // empty
  }

  async getPlxManager(): Promise<BlePlxManager> {
    while (bleManagerResetPromise) {
      await this.waitForManagerReset();
    }
    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    if (!this.blePlxManager) this.blePlxManager = new BlePlxManager();
    return this.blePlxManager;
  }

  private async waitForManagerReset(): Promise<void> {
    if (!bleManagerResetPromise) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bleManagerResetPromise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(this.createWedgedBleSetupError()),
            BLE_CONNECT_TIMEOUT_MS
          );
        }),
      ]);
    } catch {
      // A timeout or failed destroy is not permission to reuse the old singleton.
      throw this.createWedgedBleSetupError();
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async resolveCharacteristics(device: Device): Promise<ResolvedBleCharacteristics> {
    await device.discoverAllServicesAndCharacteristics();
    let infos = tryToGetConfiguration(device);
    let characteristics: Characteristic[] | undefined;

    if (!infos) {
      for (const serviceUuid of getBluetoothServiceUuids()) {
        try {
          characteristics = await device.characteristicsForService(serviceUuid);
          infos = getInfosForServiceUuid(serviceUuid, 'classic');
          break;
        } catch (e) {
          Log?.error(e);
        }
      }
    }

    if (!infos) {
      const services = await device.services();
      Log?.debug(
        '[ReactNativeBleTransport] Known OneKey service UUID not found, discovered services:',
        services?.map(service => service.uuid)
      );
    }

    if (!infos) {
      try {
        Log?.debug('cancel connection when service not found');
        await device.cancelConnection();
      } catch (e) {
        Log?.debug('cancel connection error when service not found: ', e.message || e.reason);
      }
      throw ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound);
    }

    const { serviceUuid, writeUuid, notifyUuid } = infos;

    if (!serviceUuid) {
      throw ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound);
    }

    if (!characteristics) {
      characteristics = await device.characteristicsForService(serviceUuid);
    }

    if (!characteristics) {
      throw ERRORS.TypedError(HardwareErrorCode.BleCharacteristicNotFound);
    }

    let writeCharacteristic;
    let notifyCharacteristic;
    for (const c of characteristics) {
      if (isSameBleUuid(c.uuid, writeUuid)) {
        writeCharacteristic = c;
      } else if (isSameBleUuid(c.uuid, notifyUuid)) {
        notifyCharacteristic = c;
      }
    }

    if (!writeCharacteristic) {
      throw ERRORS.TypedError('BLECharacteristicNotFound: write characteristic not found');
    }

    if (!notifyCharacteristic) {
      throw ERRORS.TypedError('BLECharacteristicNotFound: notify characteristic not found');
    }

    if (!hasWritableCapability(writeCharacteristic)) {
      throw ERRORS.TypedError('BLECharacteristicNotWritable: write characteristic not writable');
    }

    if (!notifyCharacteristic.isNotifiable) {
      throw ERRORS.TypedError(
        'BLECharacteristicNotNotifiable: notify characteristic not notifiable'
      );
    }

    return {
      writeCharacteristic,
      notifyCharacteristic,
    };
  }

  private isCurrentRunPromiseDevice(uuid: string): boolean {
    return (
      this.runPromiseDeviceId !== null &&
      canonicalizeRnBleId(this.runPromiseDeviceId) === canonicalizeRnBleId(uuid)
    );
  }

  attachDisconnectSubscription(transport: BleTransport, device: Device, rawUuid: string) {
    const uuid = canonicalizeRnBleId(rawUuid);
    transport.disconnectSubscription?.remove();
    const { monitorToken } = transport;
    transport.disconnectSubscription = device.onDisconnected(() => {
      if (this.firmwareUploadWriteRecoveryIds.has(uuid)) {
        Log?.debug('device disconnect ignored during FirmwareUpload write recovery: ', uuid);
        return;
      }
      if (transportCache[uuid] !== transport) {
        Log?.debug('device disconnect ignored for stale transport: ', device?.id);
        return;
      }
      if (this.monitorTokens.get(uuid) !== monitorToken) {
        Log?.debug('device disconnect ignored for stale generation: ', device?.id);
        return;
      }

      try {
        Log?.debug('device disconnect: ', device?.id);
        this.emitDeviceDisconnect(uuid, device?.name, monitorToken);
        if (this.runPromise && this.isCurrentRunPromiseDevice(uuid)) {
          const error = ERRORS.TypedError(HardwareErrorCode.BleConnectedError);
          this.runPromise.reject(error);
        }
      } catch (e) {
        Log?.debug('device disconnect error: ', e);
      } finally {
        this.release(uuid, true);
      }
    });
  }

  private emitDeviceDisconnect(uuid: string, name: string | null | undefined, token?: number) {
    if (token === undefined || this.disconnectEventTokens.get(uuid) === token) {
      return;
    }
    if (this.monitorTokens.get(uuid) !== token) {
      Log?.debug('device disconnect event ignored for stale generation: ', uuid);
      return;
    }
    this.disconnectEventTokens.set(uuid, token);
    this.emitter?.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, {
      name,
      id: uuid,
      connectId: uuid,
    });
  }

  async reconnectFirmwareUploadTransport(rawUuid: string, transport: BleTransport) {
    const uuid = canonicalizeRnBleId(rawUuid);
    this.firmwareUploadWriteRecoveryIds.add(uuid);
    try {
      transport.disconnectSubscription?.remove();
      transport.disconnectSubscription = undefined;
      transport.notifySubscription?.remove();
      transport.notifySubscription = undefined;

      let { device } = transport;
      const isConnected = await device.isConnected().catch(() => false);
      if (!isConnected) {
        try {
          device = await this.connectWithTimeout(uuid, () => device.connect(connectOptions));
        } catch (e) {
          if (
            e.errorCode === BleErrorCode.DeviceMTUChangeFailed ||
            e.errorCode === BleErrorCode.OperationCancelled
          ) {
            device = await this.connectWithTimeout(uuid, () => device.connect());
          } else if (e.errorCode !== BleErrorCode.DeviceAlreadyConnected) {
            throw e;
          }
        }
      }

      const { writeCharacteristic, notifyCharacteristic } =
        await this.resolveCharacteristicsWithTimeout(uuid, device);

      transport.device = device;
      transport.writeCharacteristic = writeCharacteristic;
      transport.notifyCharacteristic = notifyCharacteristic;
      const monitorToken = this.nextMonitorToken;
      this.nextMonitorToken += 1;
      const notifyTransactionId = `${uuid}:notify:${monitorToken}`;
      transport.monitorToken = monitorToken;
      transport.notifyTransactionId = notifyTransactionId;
      this.monitorTokens.set(uuid, monitorToken);
      transport.notifySubscription = this._monitorCharacteristic(
        notifyCharacteristic,
        uuid,
        monitorToken,
        notifyTransactionId
      );
      this.attachDisconnectSubscription(transport, device, uuid);
    } finally {
      this.firmwareUploadWriteRecoveryIds.delete(uuid);
    }
  }

  /**
   * 获取设备列表
   * 在搜索超过超时时间或设备数量大于 5 台时，返回 OneKey 设备，
   * @returns
   */
  async enumerate() {
    const scanStartedAt = Date.now();
    let firstDeviceMs: number | undefined;
    const blePlxManager = await this.getPlxManager();
    if (Platform.OS === 'android' && Platform.Version >= 31) {
      Log?.debug('requesting permissions, please wait...');

      const resultConnect = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      ]);

      Log?.debug('requesting permissions, result: ', resultConnect);
      if (
        resultConnect[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] !== 'granted' ||
        resultConnect[PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN] !== 'granted'
      ) {
        throw ERRORS.TypedError(HardwareErrorCode.BleLocationError);
      }
    }
    await subscribeBleOn(blePlxManager);

    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    return new Promise<IOneKeyDevice[]>((resolve, reject) => {
      const deviceList: IOneKeyDevice[] = [];
      let finished = false;
      let scanCleanup: Promise<void> | undefined;
      const finishScan = (error?: unknown) => {
        if (scanCleanup) return scanCleanup;
        finished = true;
        clearScanTimer();
        scanCleanup = this.runNativeTeardown('scan', blePlxManager, async () => {
          await blePlxManager.stopDeviceScan();
        }).then(() => {
          this.scanCleanups.delete(cancelScan);
          if (error) reject(error);
          else resolve(deviceList.map(withBleColorCode));
        });
        return scanCleanup;
      };
      const cancelScan = () =>
        finishScan(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
      this.scanCleanups.add(cancelScan);

      const clearScanTimer = timer.timeout(() => {
        Log?.debug('[ReactNativeBleTransport] scan completed', {
          elapsedMs: Date.now() - scanStartedAt,
          firstDeviceMs,
          deviceCount: deviceList.length,
          scanWindowMs: this.scanTimeout,
        });
        finishScan();
      }, this.scanTimeout);

      blePlxManager.startDeviceScan(
        getBluetoothServiceUuids(),
        {
          allowDuplicates: true,
          scanMode: ScanMode.LowLatency,
        },
        (error, device) => {
          if (error) {
            Log?.debug('ble scan error: ', error);
            if (error.errorCode === BleErrorCode.BluetoothPoweredOff) {
              finishScan(ERRORS.TypedError(HardwareErrorCode.BlePoweredOff));
            } else if (error.errorCode === BleErrorCode.BluetoothUnsupported) {
              finishScan(ERRORS.TypedError(HardwareErrorCode.BleUnsupported));
            } else if (error.errorCode === BleErrorCode.BluetoothUnauthorized) {
              finishScan(ERRORS.TypedError(HardwareErrorCode.BleLocationError));
            } else if (error.errorCode === BleErrorCode.LocationServicesDisabled) {
              finishScan(ERRORS.TypedError(HardwareErrorCode.BleLocationServicesDisabled));
            } else if (error.errorCode === BleErrorCode.ScanStartFailed) {
              // Android Bluetooth will report an error when the search frequency is too fast,
              // then nothing is processed and an empty array of devices is returned.
              // Then the next search will be back to normal
            } else {
              finishScan(ERRORS.TypedError(HardwareErrorCode.BleScanError, error.reason ?? ''));
            }
            return;
          }

          // The native scan is filtered to the OneKey communication service, so an
          // unnamed iOS advertisement rejected below can still carry the color.
          rememberBleColorCode(device);
          const displayName = getDeviceDisplayName(device);
          // iOS may report a service-only advertisement before the named scan response.
          // Do not cache that incomplete advertisement as an unknown device.
          const isUnnamedIOSPeripheral = Platform.OS === 'ios' && !displayName?.trim();
          const isOneKey =
            !isUnnamedIOSPeripheral &&
            isOnekeyBluetoothDevice({
              id: device?.id,
              name: device?.name,
              localName: device?.localName,
              // The native scan is already restricted to the OneKey communication service,
              // but ble-plx permits the returned advertisement field to be null.
              serviceUuids: device?.serviceUUIDs ?? getBluetoothServiceUuids(),
            });
          if (isOneKey) {
            addDevice(device as unknown as Device);
          } else if (displayName && /\bpro\s*2\b/i.test(displayName)) {
            Log?.debug('[ReactNativeBleTransport] Pro2-like BLE device was not accepted:', {
              name: device?.name,
              localName: device?.localName,
              id: device?.id,
              serviceUUIDs: device?.serviceUUIDs,
            });
          }
        }
      );

      if (finished) return;
      getConnectedDeviceIds(Platform.OS === 'ios' ? getBluetoothServiceUuids() : []).then(
        devices => {
          for (const device of devices) {
            const localName =
              'localName' in device && typeof device.localName === 'string'
                ? device.localName
                : null;
            if (
              isOnekeyBluetoothDevice({
                id: device.id,
                name: device.name,
                localName,
                serviceUuids: device.serviceUUIDs,
              })
            ) {
              Log?.debug('search connected peripheral: ', device.id);
              addDevice(device as unknown as Device);
            }
          }
        },
        error => Log?.debug('search connected peripheral failed:', error)
      );

      const addDevice = (device: Device) => {
        const canonicalId = canonicalizeRnBleId(device.id);
        const canonicalDevice =
          canonicalId === device.id ? device : ({ ...device, id: canonicalId } as Device);
        // A sighting is presence evidence even when the same device was already
        // listed by an earlier round; the connect that follows may spend it.
        if (Platform.OS === 'ios') this.iosLastAdvertisedAt.set(canonicalId, Date.now());
        if (!finished && deviceList.every(d => d.id !== canonicalId)) {
          firstDeviceMs ??= Date.now() - scanStartedAt;
          const displayName = getDeviceDisplayName(canonicalDevice) ?? 'Unknown BLE Device';

          deviceList.push({
            ...canonicalDevice,
            id: canonicalId,
            name: displayName,
            commType: 'ble',
          } as IOneKeyDevice);
          Log?.debug('[ReactNativeBleTransport] OneKey BLE device discovered', {
            deviceId: canonicalId,
            name: displayName,
            serviceUUIDs: canonicalDevice.serviceUUIDs,
            // 5 = advertises a color slot; 4 = BLE firmware before 1.0.23.
            manufacturerDataLength: getManufacturerDataLength(canonicalDevice),
            bleColorCode: bleColorCodesById.get(canonicalId.toLowerCase()),
          });
        }
      };
    });
  }

  private async installTransportForAcquire(
    uuid: string,
    device: Device,
    characteristics?: ResolvedBleCharacteristics
  ) {
    const { writeCharacteristic, notifyCharacteristic } =
      characteristics ?? (await this.resolveCharacteristicsWithTimeout(uuid, device));
    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    const transport = new BleTransport(device, writeCharacteristic, notifyCharacteristic);
    transport.mtuSize = typeof device.mtu === 'number' ? device.mtu : undefined;
    const monitorToken = this.nextMonitorToken;
    this.nextMonitorToken += 1;
    const notifyTransactionId = `${uuid}:notify:${monitorToken}`;
    transport.monitorToken = monitorToken;
    transport.notifyTransactionId = notifyTransactionId;
    this.monitorTokens.set(uuid, monitorToken);
    transport.notifySubscription = this._monitorCharacteristic(
      transport.notifyCharacteristic,
      uuid,
      monitorToken,
      notifyTransactionId
    );
    transportCache[uuid] = transport;
    this.protocolV2HighVolumeLogSignatures.set(uuid, new Set());
    this.protocolV2Assemblers.set(
      uuid,
      new ProtocolV2FrameAssembler(PROTOCOL_V2_BLE_FRAME_MAX_BYTES)
    );

    if (Platform.OS === 'ios') {
      await new Promise<void>(resolve => {
        setTimeout(resolve, IOS_NOTIFY_READY_DELAY_MS);
      });
    } else if (Platform.OS === 'android') {
      await delay(ANDROID_NOTIFY_READY_DELAY_MS);
    }
    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);

    Log?.debug('[ReactNativeBleTransport] BLE MTU ready', {
      connectionId: monitorToken,
      platform: Platform.OS,
      requested: getRequestedBleMtu(),
      actual: transport.mtuSize,
    });

    return transport;
  }

  async acquire(input: FirmwareInstallBleAcquireInput) {
    const rawUuid = input.uuid;
    const uuid = rawUuid ? canonicalizeRnBleId(rawUuid) : '';

    if (!uuid) {
      throw ERRORS.TypedError(HardwareErrorCode.BleRequiredUUID);
    }

    const normalizedInput = uuid === rawUuid ? input : { ...input, uuid };
    return this.runLifecycleOperation(uuid, () => this.acquireUnlocked(normalizedInput));
  }

  private createBondAbortController(uuid: string): AbortController {
    const controller = new AbortController();
    let controllers = this.activeBondControllers.get(uuid);
    if (!controllers) {
      controllers = new Set();
      this.activeBondControllers.set(uuid, controllers);
    }
    controllers.add(controller);
    return controller;
  }

  private releaseBondAbortController(uuid: string, controller: AbortController): void {
    const controllers = this.activeBondControllers.get(uuid);
    if (!controllers) return;
    controllers.delete(controller);
    if (controllers.size === 0) {
      this.activeBondControllers.delete(uuid);
    }
  }

  private abortActiveBonding(rawUuid?: string): void {
    const uuid = rawUuid !== undefined ? canonicalizeRnBleId(rawUuid) : undefined;
    if (uuid !== undefined) {
      this.activeBondControllers.get(uuid)?.forEach(controller => controller.abort());
      return;
    }
    this.activeBondControllers.forEach(controllers => {
      controllers.forEach(controller => controller.abort());
    });
  }

  /**
   * stop(), cancel(), or disconnect() aborts bonding. Match other acquire
   * paths: report BleDeviceDisconnected so callers do not treat this as a
   * pairing failure that should pop another system dialog.
   */
  private throwIfBondingStopped(signal?: AbortSignal): void {
    if (this.stopped || signal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    }
  }

  /** Retry delay that rejects as soon as stop() or cancel() aborts bonding. */
  private delayUnlessBondingStopped(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.stopped || signal?.aborted) {
        reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
        return;
      }
      const onAbort = () => {
        clearTimeout(timeout);
        reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
      };
      const timeout = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        if (this.stopped || signal?.aborted) {
          reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
          return;
        }
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Android must bond before GATT so the peripheral cannot trigger its own
   * pairing mid-session. Three cases:
   * - The authoritative bonded list already has the device (OK-66336): skip
   *   createBond entirely. BluetoothDevice#bondState can be stale (BOND_NONE)
   *   and a blind createBond() then pops a redundant system dialog.
   * - createBond() returns { bonded: false, bonding: false } (OK-64703): retry a
   *   bounded number of times with a short settle delay.
   * - Retries exhausted: report a re-pairing error for a device this transport
   *   previously observed bonded, otherwise keep the "never paired" error.
   */
  private async ensureAndroidBond(rawUuid: string, acquireSignal?: AbortSignal): Promise<void> {
    const uuid = canonicalizeRnBleId(rawUuid);
    const localController = acquireSignal ? undefined : this.createBondAbortController(uuid);
    const signal = acquireSignal ?? localController?.signal;
    try {
      this.throwIfBondingStopped(signal);
      const key = normalizeBleMac(uuid);

      try {
        const bonded = await findBondedDevice(uuid);
        this.throwIfBondingStopped(signal);
        if (bonded) {
          this.knownBondedDevices.add(key);
          Log?.debug(
            '[ReactNativeBleTransport] Android device already bonded, skipping createBond:',
            uuid
          );
          return;
        }
      } catch (error) {
        this.throwIfBondingStopped(signal);
        // getBondedDevices can fail on older native builds or a transient adapter
        // error; fall back to the legacy pairDevice path below.
        Log?.debug(
          '[ReactNativeBleTransport] Android bonded list query failed, using pairDevice:',
          {
            uuid,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }

      for (let attempt = 0; attempt < ANDROID_BOND_ATTEMPTS; attempt += 1) {
        this.throwIfBondingStopped(signal);
        let bondState;
        try {
          bondState = await pairDevice(uuid);
        } catch (error) {
          this.throwIfBondingStopped(signal);
          throw error;
        }
        this.throwIfBondingStopped(signal);
        if (bondState.bonding) {
          await onDeviceBondState(uuid, signal, {
            systemInitiated: bondState.initiated === false,
          });
          this.throwIfBondingStopped(signal);
          this.knownBondedDevices.add(key);
          return;
        }
        if (bondState.bonded) {
          this.knownBondedDevices.add(key);
          return;
        }
        // { bonded: false, bonding: false }: createBond() could not start. Give the
        // device a moment to become visible/connectable before the next attempt.
        if (attempt + 1 < ANDROID_BOND_ATTEMPTS) {
          await this.delayUnlessBondingStopped(ANDROID_BOND_RETRY_DELAY_MS, signal);
        }
      }

      this.throwIfBondingStopped(signal);
      if (this.knownBondedDevices.has(key)) {
        throw ERRORS.TypedError(
          HardwareErrorCode.BleDeviceBondError,
          'Bluetooth pairing could not be restarted for a previously paired device',
          { phase: 'bond', reason: 'peer_removed_pairing', attempts: ANDROID_BOND_ATTEMPTS }
        );
      }
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceNotBonded, 'device is not bonded');
    } finally {
      if (localController) {
        this.releaseBondAbortController(uuid, localController);
      }
    }
  }

  private async acquireUnlocked(input: FirmwareInstallBleAcquireInput) {
    this.throwIfBondingStopped();
    const {
      uuid: rawUuid,
      forceCleanRunPromise,
      expectedProtocol,
      skipProtocolProbe,
      onlyConnectBleDevice,
      abortSignal,
    } = input;
    const uuid = canonicalizeRnBleId(rawUuid);
    const bondController = this.createBondAbortController(uuid);
    const bondSignal = bondController.signal;
    try {
      const cachedTransport = transportCache[uuid];
      if (skipProtocolProbe && !cachedTransport && this.blePlxManager) {
        Log?.debug(
          '[ReactNativeBleTransport] refresh uncached BLE connection for firmware install:',
          uuid
        );
        const manager = this.blePlxManager;
        await this.runNativeTeardown(uuid, manager, async () => {
          await this.runBestEffortNativeOperation(
            'firmware install reconnect: cancel uncached device connection',
            () => manager.cancelDeviceConnection(uuid)
          );
        });
      }
      if (cachedTransport) {
        if (skipProtocolProbe) {
          Log?.debug(
            '[ReactNativeBleTransport] refresh cached BLE connection for firmware install:',
            uuid
          );
          const manager = this.blePlxManager;
          await this.releaseUnlocked(uuid, true);
          await this.runNativeTeardown(uuid, manager, async () => {
            const operations: Promise<unknown>[] = [];
            if (manager) {
              operations.push(
                this.runBestEffortNativeOperation(
                  'firmware install reconnect: cancel device connection',
                  () => manager.cancelDeviceConnection(uuid)
                )
              );
            }
            operations.push(
              this.runBestEffortNativeOperation(
                'firmware install reconnect: device cancel connection',
                () => cachedTransport.device.cancelConnection()
              )
            );
            await Promise.all(operations);
          });
        } else {
          const cachedProtocol = this.deviceProtocol.get(uuid);
          const isCachedDeviceConnected = await cachedTransport.device
            .isConnected()
            .catch(() => false);
          // A suspect GATT table is only refreshed through a new connect.
          const isCachedAndroidLinkUsable =
            Platform.OS !== 'android' || !this.androidGattCacheRefreshes.has(uuid);
          if (
            isCachedDeviceConnected &&
            isCachedAndroidLinkUsable &&
            cachedProtocol &&
            (!expectedProtocol || cachedProtocol === expectedProtocol)
          ) {
            this.throwIfBondingStopped(bondSignal);
            Log?.debug(
              '[ReactNativeBleTransport] reuse cached BLE transport:',
              uuid,
              cachedProtocol
            );
            return { uuid, protocolType: cachedProtocol };
          }

          /**
           * If the transport is not reusable due to a protocol mismatch or stale
           * connection, clean it up before creating a new transport instance.
           */
          Log?.debug('transport not reusable, will release: ', uuid);
          await this.releaseUnlocked(uuid, true);
        }
      }

      let device: Device | null = null;
      const isAndroid = Platform.OS === 'android';
      // A firmware-install reconnect always refreshes: the new firmware may expose a different table.
      const refreshAndroidGattCache =
        isAndroid && (!!skipProtocolProbe || this.androidGattCacheRefreshes.has(uuid));
      let nativeConnectOptions = connectOptions;
      let bareConnectOptions = fallbackConnectOptions;
      let connectBackstopMs = BLE_CONNECT_TIMEOUT_MS;
      if (isAndroid) {
        nativeConnectOptions = refreshAndroidGattCache
          ? androidRefreshGattConnectOptions
          : fallbackConnectOptions;
      } else if (this.takeIosPresentDeviceSighting(uuid, skipProtocolProbe)) {
        const timeout = IOS_PRESENT_DEVICE_CONNECT_TIMEOUT_MS;
        nativeConnectOptions = { ...connectOptions, timeout };
        bareConnectOptions = { ...fallbackConnectOptions, timeout };
        connectBackstopMs = IOS_PRESENT_DEVICE_CONNECT_BACKSTOP_MS;
      }
      // Only a connect that carried refreshGatt clears the marker; the fallback connects drop it.
      let androidRefreshConnectRan = false;

      if (forceCleanRunPromise && this.runPromise) {
        const error = ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise);
        this.runPromise.reject(error);
        this.runPromise = null;
        this.runPromiseDeviceId = null;
        Log?.debug(
          'Force clean Bluetooth run promise, forceCleanRunPromise: ',
          forceCleanRunPromise
        );
      }

      const blePlxManager = await this.getPlxManager();
      let skipPostConnectMtu = false;
      try {
        await subscribeBleOn(blePlxManager);
      } catch (error) {
        Log?.debug('subscribeBleOn error: ', error);
        throw error;
      }

      this.throwIfBondingStopped(bondSignal);
      if (Platform.OS === 'android') {
        // Initiate bonding locally before GATT can trigger peripheral-initiated pairing.
        try {
          await this.ensureAndroidBond(uuid, bondSignal);
        } catch (error) {
          await this.runNativeTeardown(uuid, blePlxManager, async () => {
            await this.runBestEffortNativeOperation('bond failure: cancel manager connection', () =>
              blePlxManager.cancelDeviceConnection(uuid)
            );
          });
          throw error;
        }
      }
      this.throwIfBondingStopped(bondSignal);

      if (!device) {
        const devices = await blePlxManager.devices([uuid]);
        [device] = devices;
      }

      if (!device) {
        const connectedDevice = await blePlxManager.connectedDevices(getBluetoothServiceUuids());
        const deviceFilter = connectedDevice.filter(
          connected => canonicalizeRnBleId(connected.id) === uuid
        );
        Log?.debug(`found connected device count: ${deviceFilter.length}`);
        [device] = deviceFilter;
      }

      if (!device) {
        Log?.debug('try to connect to device: ', uuid);
        try {
          device = await this.connectWithTimeout(
            uuid,
            () => blePlxManager.connectToDevice(uuid, nativeConnectOptions),
            connectBackstopMs
          );
          androidRefreshConnectRan = refreshAndroidGattCache;
        } catch (e) {
          Log?.debug('try to connect to device has error: ', e);
          if (shouldRethrowBleSetupError(e)) {
            throw e;
          }
          if (isMtuOrCancelledConnectError(e)) {
            skipPostConnectMtu = true;
            Log?.debug('first try to reconnect without params');
            device = await this.connectWithTimeout(
              uuid,
              () => blePlxManager.connectToDevice(uuid, bareConnectOptions),
              connectBackstopMs
            );
          } else if (e.errorCode === BleErrorCode.DeviceAlreadyConnected) {
            Log?.debug('device already connected');
            throw ERRORS.TypedError(HardwareErrorCode.BleAlreadyConnected);
          } else {
            remapError(e);
          }
        }
      }

      if (!device) {
        throw ERRORS.TypedError(HardwareErrorCode.BleConnectedError, 'unable to connect to device');
      }

      if (
        refreshAndroidGattCache &&
        !androidRefreshConnectRan &&
        (await device.isConnected().catch(() => false))
      ) {
        // refreshGatt only reaches the stack through a connect. A link that is still up would
        // skip the connect below and keep serving the stale table, so it is dropped first.
        await this.dropAndroidLink(uuid, blePlxManager, device, 'gatt cache refresh');
        this.throwIfBondingStopped(bondSignal);
      }

      if (!(await device.isConnected())) {
        Log?.debug('not connected, try to connect to device: ', uuid);
        const disconnectedDevice = device;

        try {
          device = await this.connectWithTimeout(
            uuid,
            () => disconnectedDevice.connect(nativeConnectOptions),
            connectBackstopMs
          );
          androidRefreshConnectRan = refreshAndroidGattCache;
        } catch (e) {
          Log?.debug('not connected, try to connect to device has error: ', e);
          if (shouldRethrowBleSetupError(e)) {
            throw e;
          }
          if (isMtuOrCancelledConnectError(e)) {
            skipPostConnectMtu = true;
            Log?.debug('second try to reconnect without params');
            try {
              device = await this.connectWithTimeout(
                uuid,
                () => disconnectedDevice.connect(bareConnectOptions),
                connectBackstopMs
              );
            } catch (fallbackError) {
              Log?.debug('last try to reconnect error: ', fallbackError);
              // last try to reconnect device if this issue exists
              // https://github.com/dotintent/react-native-ble-plx/issues/426
              if (fallbackError.errorCode === BleErrorCode.OperationCancelled) {
                Log?.debug('last try to reconnect');
                await disconnectedDevice.cancelConnection();
                device = await this.connectWithTimeout(
                  uuid,
                  () => disconnectedDevice.connect(bareConnectOptions),
                  connectBackstopMs
                );
              } else {
                remapError(fallbackError);
              }
            }
          } else {
            remapError(e);
          }
        }
      }

      const drainIfAcquireCancelled = async () => {
        if (this.stopped || bondSignal.aborted) {
          // Native connect can succeed before or during post-connect setup after
          // cancellation, before this link enters transportCache. Drain
          // manager-owned teardown before rejecting acquire.
          await this.disconnectUnlocked(uuid);
          this.throwIfBondingStopped(bondSignal);
        }
      };

      await drainIfAcquireCancelled();
      if (Platform.OS === 'android' && !(await device.isConnected().catch(() => false))) {
        const disconnectedDevice = device;
        await this.runNativeTeardown(uuid, blePlxManager, async () => {
          await Promise.all([
            this.runBestEffortNativeOperation('connect failure: cancel manager connection', () =>
              blePlxManager.cancelDeviceConnection(uuid)
            ),
            this.runBestEffortNativeOperation('connect failure: cancel device connection', () =>
              disconnectedDevice.cancelConnection()
            ),
          ]);
        });
        throw ERRORS.TypedError(HardwareErrorCode.BleConnectedError, 'device is not connected');
      }
      await drainIfAcquireCancelled();
      let characteristics: ResolvedBleCharacteristics | undefined;
      if (isAndroid) {
        if (refreshAndroidGattCache) {
          // refreshGatt has already started a full rediscovery; let it finish before the MTU
          // exchange so the request is not queued behind it.
          characteristics = await this.resolveCharacteristicsWithTimeout(uuid, device);
          if (androidRefreshConnectRan) this.androidGattCacheRefreshes.delete(uuid);
          await drainIfAcquireCancelled();
        }
        device = await this.negotiateAndroidMtu(uuid, blePlxManager, device);
      } else if (!skipPostConnectMtu) {
        // Match 1.1.31: MTU is a connect() best-effort. If connect already fell back
        // without requestMTU, do not put another requestMTU on the native serial
        // queue — that is what wedges GATT after Account#2 reconnect.
        const mtuResult = await resolveNegotiatedMtu(device, transactionId =>
          blePlxManager.cancelTransaction(transactionId)
        );
        device = mtuResult.device;
        if (mtuResult.timedOut) {
          await drainIfAcquireCancelled();
          Log?.debug(
            '[ReactNativeBleTransport] post-connect MTU timed out, reconnecting without requesting MTU'
          );
          const timedOutDevice = device;
          let mtuTeardownSettled = false;
          await this.runNativeTeardown(uuid, blePlxManager, async () => {
            await this.runBestEffortNativeOperation('mtu timeout: cancel device connection', () =>
              timedOutDevice.cancelConnection()
            );
            mtuTeardownSettled = true;
          });
          await drainIfAcquireCancelled();
          if (!mtuTeardownSettled || this.blePlxManager !== blePlxManager) {
            // The teardown budget expired and the manager that owned timedOutDevice was reset.
            throw ERRORS.TypedError(HardwareErrorCode.BleTimeoutError, 'BLE MTU cleanup timed out');
          }
          try {
            device = await this.connectWithTimeout(
              uuid,
              () => timedOutDevice.connect(bareConnectOptions),
              connectBackstopMs
            );
          } catch (error) {
            if (shouldRethrowBleSetupError(error)) throw error;
            if (
              (error as { errorCode?: unknown })?.errorCode === BleErrorCode.DeviceAlreadyConnected
            ) {
              // GATT resolution and the protocol probe below still validate the retained link.
              device = timedOutDevice;
            } else {
              remapError(error);
            }
          }
        }
      }
      await drainIfAcquireCancelled();
      const acquiredDevice = device;
      const { writeCharacteristic, notifyCharacteristic } =
        characteristics ?? (await this.resolveCharacteristicsWithTimeout(uuid, acquiredDevice));
      await drainIfAcquireCancelled();

      const protocolHint = expectedProtocol
        ? undefined
        : input.protocolHint ?? this.deviceProtocolHints.get(uuid);

      // release transport before new transport instance
      await this.releaseUnlocked(uuid, true);
      if (protocolHint) {
        this.deviceProtocolHints.set(uuid, protocolHint);
      }

      try {
        await this.installTransportForAcquire(uuid, acquiredDevice, {
          writeCharacteristic,
          notifyCharacteristic,
        });

        if (skipProtocolProbe) {
          if (!expectedProtocol) {
            throw ERRORS.TypedError(
              HardwareErrorCode.RuntimeError,
              'skipProtocolProbe requires an expected BLE protocol'
            );
          }
          const hasConfirmedProtocol =
            this.sessionProtocols.get(uuid) === expectedProtocol ||
            (expectedProtocol === 'V2' && this.confirmedProtocolV2.has(uuid));
          if (!hasConfirmedProtocol) {
            throw ERRORS.TypedError(
              HardwareErrorCode.RuntimeError,
              'skipProtocolProbe requires a previously confirmed protocol for this BLE endpoint'
            );
          }
          this.deviceProtocol.set(uuid, expectedProtocol);
          this.sessionProtocols.set(uuid, expectedProtocol);
          this.protocolReprobeFailures.delete(uuid);
          Log?.debug('[ReactNativeBleTransport] protocol selected without probe', {
            deviceId: uuid,
            protocol: expectedProtocol,
            source: 'firmware-install-reconnect',
          });
          const currentTransport = transportCache[uuid];
          if (!currentTransport) {
            throw ERRORS.TypedError(HardwareErrorCode.TransportNotFound);
          }
          this.attachDisconnectSubscription(currentTransport, currentTransport.device, uuid);
          return { uuid, protocolType: expectedProtocol };
        }

        const protocolType = await this.detectProtocol(
          uuid,
          expectedProtocol,
          protocolHint,
          async () => {
            await this.installTransportForAcquire(uuid, acquiredDevice);
          },
          {
            isKnownLegacyV1Device: isLegacyProtocolV1BleName(
              acquiredDevice.name ?? acquiredDevice.localName
            ),
            onlyConnectBleDevice,
            abortSignal,
          }
        );
        this.throwIfBondingStopped(bondSignal);
        const currentTransport = transportCache[uuid];
        if (!currentTransport) {
          throw ERRORS.TypedError(HardwareErrorCode.TransportNotFound);
        }
        this.attachDisconnectSubscription(currentTransport, currentTransport.device, uuid);
        return { uuid, protocolType };
      } catch (error) {
        // A failed acquire must retire the physical link before Core retries. Logical
        // release leaves GATT connected even when neither protocol receives a response.
        await this.disconnectUnlocked(uuid);
        throw error;
      }
    } finally {
      this.releaseBondAbortController(uuid, bondController);
    }
  }

  _monitorCharacteristic(
    characteristic: Characteristic,
    rawUuid: string,
    monitorToken: number,
    notifyTransactionId: string
  ): Subscription {
    const uuid = canonicalizeRnBleId(rawUuid);
    let bufferLength = 0;
    let buffer: any[] = [];
    const subscription = characteristic.monitor((error, c) => {
      const isCurrentMonitor = this.monitorTokens.get(uuid) === monitorToken;
      if (error) {
        Log?.debug(
          `error monitor ${characteristic.uuid}, deviceId: ${characteristic.deviceID}: ${
            error as unknown as string
          }`
        );
        if (this.firmwareUploadWriteRecoveryIds.has(uuid)) {
          Log?.debug('notify error ignored during FirmwareUpload write recovery: ', uuid);
          return;
        }
        if (!isCurrentMonitor) {
          Log?.debug('monitor error ignored for stale transport: ', uuid, notifyTransactionId);
          return;
        }
        if (Platform.OS === 'ios' && isIosPeerRemovedPairingInformation(error)) {
          const staleBondError = toIosStaleBondError(error);
          if (this.getActiveProtocol(uuid) === 'V2') {
            this.rejectProtocolV2Frames(uuid, staleBondError);
            return;
          }
          if (this.runPromise && this.isCurrentRunPromiseDevice(uuid)) {
            this.runPromise.reject(staleBondError);
          }
          return;
        }
        if (Platform.OS === 'android' && isStaleGattTableNotifyReason(error.reason)) {
          this.androidGattCacheRefreshes.add(uuid);
        }
        if (this.getActiveProtocol(uuid) === 'V2') {
          let errorCode:
            | typeof HardwareErrorCode.BleCharacteristicNotifyError
            | typeof HardwareErrorCode.BleCharacteristicNotifyChangeFailure
            | typeof HardwareErrorCode.BleTimeoutError =
            HardwareErrorCode.BleCharacteristicNotifyError;
          if (error.reason?.includes('The connection has timed out unexpectedly')) {
            errorCode = HardwareErrorCode.BleTimeoutError;
          } else if (
            isStaleGattTableNotifyReason(error.reason) ||
            error.reason?.includes('notify change failed for device')
          ) {
            errorCode = HardwareErrorCode.BleCharacteristicNotifyChangeFailure;
          }
          this.rejectProtocolV2Frames(uuid, ERRORS.TypedError(errorCode));
          return;
        }
        if (this.runPromise && this.isCurrentRunPromiseDevice(uuid)) {
          let ERROR:
            | typeof HardwareErrorCode.BleCharacteristicNotifyError
            | typeof HardwareErrorCode.BleTimeoutError =
            HardwareErrorCode.BleCharacteristicNotifyError;
          if (error.reason?.includes('The connection has timed out unexpectedly')) {
            ERROR = HardwareErrorCode.BleTimeoutError;
          }
          if (
            isStaleGattTableNotifyReason(error.reason) ||
            error.reason?.includes('notify change failed for device')
          ) {
            const notifyError = ERRORS.TypedError(
              HardwareErrorCode.BleCharacteristicNotifyChangeFailure
            );
            this.runPromise.reject(notifyError);
            Log?.debug(
              `${HardwareErrorCode.BleCharacteristicNotifyChangeFailure} ${error.message}    ${error.reason}`
            );
            return;
          }
          const notifyError = ERRORS.TypedError(ERROR);
          if (ERROR === HardwareErrorCode.BleTimeoutError) {
            this.monitorTimeoutErrors.add(notifyError);
          }
          this.runPromise.reject(notifyError);
          Log?.debug(': monitor notify error, and has unreleased Promise', Error);
        }

        return;
      }

      if (!isCurrentMonitor) {
        Log?.debug('monitor data ignored for stale transport: ', uuid, notifyTransactionId);
        return;
      }

      if (!c) {
        throw ERRORS.TypedError(HardwareErrorCode.BleMonitorError);
      }

      try {
        const data = Buffer.from(c.value as string, 'base64');
        const protocol = this.getActiveProtocol(uuid);
        if (!protocol) {
          Log?.debug('monitor data ignored before protocol detection: ', uuid);
          return;
        }
        if (protocol === 'V2') {
          this.handleProtocolV2Notification(uuid, monitorToken, new Uint8Array(data));
          return;
        }
        // console.log('[hd-transport-react-native] Received a packet, ', 'buffer: ', data);
        if (isHeaderChunk(data)) {
          bufferLength = data.readInt32BE(5);
          buffer = [...data.subarray(3)];
        } else {
          buffer = buffer.concat([...data]);
        }

        if (buffer.length - PROTOCOL_V1_MESSAGE_HEADER_SIZE >= bufferLength) {
          const value = Buffer.from(buffer);
          // console.log(
          //   '[hd-transport-react-native] Received a complete packet of data, resolve Promise, this.runPromise: ',
          //   this.runPromise,
          //   'buffer: ',
          //   value
          // );
          bufferLength = 0;
          buffer = [];
          if (this.isCurrentRunPromiseDevice(uuid)) {
            this.runPromise?.resolve(value.toString('hex'));
          }
        }
      } catch (error) {
        Log?.debug('monitor data error: ', error);
        const notifyError = ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
        if (this.getActiveProtocol(uuid) === 'V2') {
          this.rejectProtocolV2Frames(uuid, notifyError);
        } else if (this.isCurrentRunPromiseDevice(uuid)) {
          this.runPromise?.reject(notifyError);
        }
      }
    }, notifyTransactionId);

    return subscription;
  }

  async release(
    rawUuid: string,
    onclose = false,
    keepSession = false,
    options: { retainLink?: boolean } = {}
  ) {
    const uuid = canonicalizeRnBleId(rawUuid);
    return this.runLifecycleOperation(uuid, () =>
      this.releaseUnlocked(uuid, onclose, keepSession, options)
    );
  }

  private async releaseUnlocked(
    uuid: string,
    onclose = false,
    keepSession = false,
    options: { retainLink?: boolean } = {}
  ) {
    const transport = transportCache[uuid];
    const retainLink = keepSession || options?.retainLink === true;
    if (
      retainLink &&
      !onclose &&
      transport &&
      this.deviceProtocol.get(uuid) === 'V2' &&
      !this.protocolV2FrameWrites.has(uuid) &&
      !this.protocolV2FramePromises.has(uuid)
    ) {
      // Keep the monitor generation and V2 session together when reusing the link.
      await this.runNativeTeardown(uuid, this.blePlxManager, () =>
        this.restoreAndroidConnectionPriority(uuid, transport)
      );
      return true;
    }
    const reason = 'React Native BLE transport released';
    this.cancelProtocolV2FrameWrite(uuid, new Error(reason));
    await this.protocolV2Links.invalidateLink(uuid, reason);
    return this.releaseNative(uuid, onclose);
  }

  private async releaseNative(rawUuid: string, onclose = false) {
    const uuid = canonicalizeRnBleId(rawUuid);
    this.cancelProtocolV2FrameWrite(uuid, new Error('React Native BLE transport released'));
    const transport = transportCache[uuid];
    const manager = this.blePlxManager;
    if (this.runPromise && this.isCurrentRunPromiseDevice(uuid)) {
      const error = ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise);
      this.runPromise.reject(error);
      this.runPromise = null;
      this.runPromiseDeviceId = null;
      this.rejectProtocolV2Frames(uuid, error);
    } else {
      this.resetProtocolV2Frames(uuid);
    }

    if (Platform.OS === 'android' && !onclose && transport) {
      this.protocolV2Assemblers.get(uuid)?.reset();
      this.resetProtocolV2Frames(uuid);
      return Promise.resolve(true);
    }

    if (transport) {
      if (this.monitorTokens.get(uuid) === transport.monitorToken) {
        this.monitorTokens.delete(uuid);
      }

      // Clean up disconnect subscription first to prevent callbacks on released transport
      Log?.debug('release: removing disconnect subscription for device: ', uuid);
      transport.disconnectSubscription?.remove();
      transport.disconnectSubscription = undefined;

      // Clean up notify subscription
      Log?.debug(
        'release: removing notify subscription, characteristic: ',
        transport.notifyCharacteristic?.uuid
      );
      transport.notifySubscription?.remove();
      transport.notifySubscription = undefined;
      if (transportCache[uuid] === transport) {
        delete transportCache[uuid];
      }
    }

    this.protocolV2HighVolumeLogSignatures.delete(uuid);

    this.deviceProtocol.delete(uuid);
    this.probingProtocols.delete(uuid);
    // Confirmed protocol and caller hints stay in deviceProtocol / protocolHint.
    this.protocolV2Assemblers.get(uuid)?.reset();
    this.protocolV2Assemblers.delete(uuid);
    this.resetProtocolV2Frames(uuid);

    await this.runNativeTeardown(uuid, manager, async () => {
      const operations: Promise<unknown>[] = [
        this.runBestEffortNativeOperation('release: restore connection priority', () =>
          this.restoreAndroidConnectionPriority(uuid, transport)
        ),
      ];
      if (transport?.notifyTransactionId && manager) {
        operations.push(
          this.runBestEffortNativeOperation('release: cancel notify transaction', () =>
            manager.cancelTransaction(transport.notifyTransactionId as string)
          )
        );
      }
      if (manager) {
        operations.push(
          this.runBestEffortNativeOperation('release: cancel transaction', () =>
            manager.cancelTransaction(uuid)
          )
        );
      }
      await Promise.all(operations);
    });

    return Promise.resolve(true);
  }

  async post(rawSession: string, name: string, data: Record<string, unknown>) {
    const session = canonicalizeRnBleId(rawSession);
    if (this.getProtocolType(session) === 'V2') {
      await this.protocolV2Links.sendFlowControl(
        session,
        () => this.createProtocolV2Adapter(session),
        name,
        data
      );
      return;
    }
    await this.call(session, name, data);
  }

  async call(
    rawUuid: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    const uuid = canonicalizeRnBleId(rawUuid);
    if (this.stopped) {
      // eslint-disable-next-line prefer-promise-reject-errors
      return Promise.reject(ERRORS.TypedError('Transport stopped.'));
    }
    if (this._messages == null) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    const protocol = this.getProtocolType(uuid);
    if (!protocol) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `Device protocol has not been detected for ${uuid}`
      );
    }
    const forceRun = name === 'Initialize' || name === 'Cancel';
    if (protocol !== 'V2' && this.runPromise && !forceRun) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportCallInProgress);
    }

    return protocol === 'V2'
      ? this.callProtocolV2(uuid, name, data, options)
      : this.callProtocolV1(uuid, name, data, options);
  }

  private async callProtocolV1(
    uuid: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    if (!this._messages) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    const transport = this.getCachedTransport(uuid);
    const messages = this._messages;
    const buffers = ProtocolV1.encodeTransportPackets(messages, name, data);
    const runPromise = createDeferred<string>();
    runPromise.promise.catch(() => undefined);
    const supersededRunPromise = this.runPromise;
    let settledSupersededRunPromise = false;
    const settleSupersededRunPromise = () => {
      if (settledSupersededRunPromise || !supersededRunPromise) return;
      settledSupersededRunPromise = true;
      // Only forceRun calls (Initialize/Cancel) reach here with a pending call. Settle
      // the superseded deferred after the replacement write finishes (or fails) so
      // downstream error/release handling cannot tear down the BLE link mid-write,
      // while still ensuring the superseded call's finally block clears its timeout timer.
      supersededRunPromise.reject(ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise));
    };
    this.runPromise = runPromise;
    this.runPromiseDeviceId = uuid;
    // A superseded call's late write failure must not clear the successor's ownership;
    // only the call that still owns the slot may release it.
    const releaseOwnershipIfCurrent = () => {
      if (this.runPromise === runPromise) {
        this.runPromise = null;
        this.runPromiseDeviceId = null;
      }
    };
    const isCurrentOwner = () => this.runPromise === runPromise;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    async function writeChunkedData(
      buffers: ByteBuffer[],
      writeFunction: (data: string) => Promise<void>,
      onError: (e: any) => void
    ) {
      const packetCapacity = Platform.OS === 'ios' ? IOS_PACKET_LENGTH : ANDROID_PACKET_LENGTH;
      let index = 0;
      let chunk = ByteBuffer.allocate(packetCapacity);

      while (index < buffers.length) {
        const buffer = buffers[index].toBuffer();
        chunk.append(buffer);
        index += 1;

        if (chunk.offset === packetCapacity || index >= buffers.length) {
          chunk.reset();
          try {
            await writeFunction(chunk.toString('base64'));
            chunk = ByteBuffer.allocate(packetCapacity);
          } catch (e) {
            onError(e);
            if (isWedgedWriteError(e)) {
              throw e;
            }
            throw ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
          }
        }
      }
    }

    async function writeFirmwareUploadChunkedData(
      buffers: ByteBuffer[],
      writeFunction: (data: string) => Promise<void>,
      onError: (e: any) => void
    ) {
      let index = 0;
      let packetsWritten = 0;
      let chunk = ByteBuffer.allocate(FIRMWARE_UPLOAD_WRITE_PACKET_CAPACITY);

      while (index < buffers.length) {
        const buffer = buffers[index].toBuffer();
        chunk.append(buffer);
        index += 1;

        if (chunk.offset === FIRMWARE_UPLOAD_WRITE_PACKET_CAPACITY || index >= buffers.length) {
          chunk.reset();
          try {
            await writeFunction(chunk.toString('base64'));
            packetsWritten += 1;
            chunk = ByteBuffer.allocate(FIRMWARE_UPLOAD_WRITE_PACKET_CAPACITY);
            if (packetsWritten % FIRMWARE_UPLOAD_WRITE_BURST_SIZE === 0 && index < buffers.length) {
              await delay(FIRMWARE_UPLOAD_WRITE_PAUSE_MS);
            }
          } catch (e) {
            onError(e);
            if (isWedgedWriteError(e)) {
              throw e;
            }
            throw ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
          }
        }
      }

      if (packetsWritten > 0) {
        await delay(FIRMWARE_UPLOAD_WRITE_FLUSH_DELAY_MS);
      }
    }

    try {
      if (name === 'EmmcFileWrite') {
        await writeChunkedData(
          buffers,
          data =>
            this.writeBlePacket(
              uuid,
              data,
              payload => transport.writeWithRetry(payload),
              isCurrentOwner
            ),
          e => {
            releaseOwnershipIfCurrent();
            Log?.error('writeCharacteristic write error: ', e);
          }
        );
      } else if (name === 'FirmwareUpload') {
        Log?.debug('[ReactNativeBleTransport] Firmware upload transport configured', {
          packetCapacity: FIRMWARE_UPLOAD_WRITE_PACKET_CAPACITY,
          burstSize: FIRMWARE_UPLOAD_WRITE_BURST_SIZE,
          pauseMs: FIRMWARE_UPLOAD_WRITE_PAUSE_MS,
          flushDelayMs: FIRMWARE_UPLOAD_WRITE_FLUSH_DELAY_MS,
          maxRetries: FIRMWARE_UPLOAD_WRITE_MAX_RETRIES,
        });
        await writeFirmwareUploadChunkedData(
          buffers,
          async data => {
            let attempt = 0;
            // Retry only congestion. Other write errors should surface immediately.
            // GATT_CONGESTED is usually transient backpressure from the Android BLE queue.
            // eslint-disable-next-line no-constant-condition
            while (true) {
              try {
                await this.writeBlePacket(
                  uuid,
                  data,
                  payload => transport.writeWithRetry(payload),
                  isCurrentOwner
                );
                return;
              } catch (error) {
                const retryType = getFirmwareUploadWriteRetryType(error);
                if (!retryType || attempt >= FIRMWARE_UPLOAD_WRITE_MAX_RETRIES) {
                  throw error;
                }
                const delayMs = resolveFirmwareUploadRetryDelay(attempt);
                Log?.debug('[ReactNativeBleTransport] FirmwareUpload write retry:', {
                  attempt: attempt + 1,
                  delayMs,
                  error,
                });
                await delay(delayMs);
                attempt += 1;
              }
            }
          },
          e => {
            releaseOwnershipIfCurrent();
            Log?.error('writeCharacteristic write error: ', e);
          }
        );
      } else {
        for (const o of buffers) {
          const outData = o.toString('base64');
          // Upload resources on low-end phones may OOM
          try {
            const shouldUseWriteWithResponse =
              Platform.OS === 'ios' && transport.writeCharacteristic.isWritableWithResponse;
            await this.writeBlePacket(
              uuid,
              outData,
              payload =>
                shouldUseWriteWithResponse
                  ? transport.writeCharacteristic.writeWithResponse(payload)
                  : transport.writeCharacteristic.writeWithoutResponse(payload),
              isCurrentOwner
            );
          } catch (e) {
            Log?.debug('writeCharacteristic write error: ', e);
            releaseOwnershipIfCurrent();
            if (isWedgedWriteError(e)) {
              throw e;
            }
            if (e.errorCode === BleErrorCode.DeviceDisconnected) {
              throw ERRORS.TypedError(HardwareErrorCode.BleDeviceNotBonded);
            } else if (e.errorCode === BleErrorCode.OperationStartFailed) {
              const writeError = ERRORS.TypedError(
                HardwareErrorCode.BleWriteCharacteristicError,
                e.reason
              );
              this.unstartedWriteErrors.add(writeError);
              throw writeError;
            } else {
              throw ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
            }
          }
        }
      }
    } finally {
      settleSupersededRunPromise();
    }

    const responseTimeoutMs =
      options?.timeoutMs ??
      (supersededRunPromise && (name === 'Initialize' || name === 'Cancel')
        ? FORCE_RUN_CANCEL_RESPONSE_TIMEOUT_MS
        : undefined);

    try {
      const response = await Promise.race([
        runPromise.promise,
        new Promise<never>((_, reject) => {
          if (responseTimeoutMs) {
            timeout = setTimeout(() => {
              const error = ERRORS.TypedError(
                HardwareErrorCode.BleTimeoutError,
                `BLE response timeout after ${responseTimeoutMs}ms for ${name}`
              );
              runPromise.reject(error);
              reject(error);
            }, responseTimeoutMs);
          }
        }),
      ]);

      if (typeof response !== 'string') {
        throw new Error('Returning data is not string.');
      }

      const jsonData = ProtocolV1.decodeMessage(messages, response);
      return check.call(jsonData);
    } catch (e) {
      const isProbeTimeout =
        options?.timeoutMs === PROTOCOL_PROBE_TIMEOUT_MS &&
        (name === 'GetFeatures' || name === 'Initialize');
      if (isProbeTimeout) {
        Log?.debug(`[ReactNativeBleTransport] Protocol V1 ${name} probe call failed:`, e);
      } else {
        Log?.error('call error: ', e);
      }
      // A call that has been superseded (forceRun) or cleaned up no longer owns the
      // transport; its late timeout must not tear down the connection the current
      // call is actively using.
      const isStaleCall = this.runPromise !== runPromise;
      if (
        !isProbeTimeout &&
        !isStaleCall &&
        (e as { errorCode?: unknown })?.errorCode === HardwareErrorCode.BleTimeoutError
      ) {
        await this.disconnect(uuid);
      }
      throw e;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (this.runPromise === runPromise) {
        this.runPromise = null;
        this.runPromiseDeviceId = null;
      }
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    // Bonding precedes GATT, so cancelDeviceConnection cannot end this wait.
    this.abortActiveBonding();
    const deviceIds = new Set([
      ...this.monitorTokens.keys(),
      ...this.sessionProtocols.keys(),
      ...this.lifecycleOperations.keys(),
      ...(this.runPromiseDeviceId ? [this.runPromiseDeviceId] : []),
    ]);
    const scans = Array.from(this.scanCleanups, cleanup => cleanup());
    this.androidPriorityResetTimers.forEach(timeout => clearTimeout(timeout));
    this.androidPriorityResetTimers.clear();
    this.androidHighPriorityDevices.clear();
    this.iosLastAdvertisedAt.clear();
    const error = ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    this.runPromise?.reject(error);
    this.runPromise = null;
    this.runPromiseDeviceId = null;
    deviceIds.forEach(uuid => this.rejectProtocolV2Frames(uuid, error));
    const manager = this.blePlxManager;
    // Cancel native setup before waiting for its lifecycle lock. Otherwise stop
    // waits for the very connect/MTU/GATT operation it needs to interrupt.
    const pendingConnections = manager
      ? Array.from(this.lifecycleOperations.keys(), uuid =>
          this.runNativeTeardown(uuid, manager, async () => {
            await this.runBestEffortNativeOperation('stop: cancel pending device connection', () =>
              manager.cancelDeviceConnection(uuid)
            );
          })
        )
      : [];
    // Release only this transport's endpoints; other connectors may share ble-plx.
    this.stopPromise = Promise.all([
      ...scans,
      ...pendingConnections,
      ...Array.from(deviceIds, uuid => this.disconnect(uuid)),
    ]).then(async () => {
      await this.protocolV2Links.invalidateAllLinks('React Native BLE transport stopped');
      await this.waitForManagerReset();
      this.blePlxManager = undefined;
      this.emitter = undefined;
    });
    return this.stopPromise;
  }

  async disconnect(rawSession: string) {
    const session = canonicalizeRnBleId(rawSession);
    this.abortActiveBonding(session);
    return this.runLifecycleOperation(session, () => this.disconnectUnlocked(session));
  }

  private async disconnectUnlocked(rawSession: string) {
    const session = canonicalizeRnBleId(rawSession);
    // The next link starts at the stack's default priority; a cached HIGH or a pending
    // Balanced restore from this link must not carry over to it.
    this.clearAndroidPriorityResetTimer(session);
    this.androidHighPriorityDevices.delete(session);
    const reason = 'React Native BLE transport disconnected';
    this.cancelProtocolV2FrameWrite(session, new Error(reason));
    await this.protocolV2Links.invalidateLink(session, reason);
    const transport = transportCache[session];
    const manager = this.blePlxManager;
    const monitorToken = transport?.monitorToken ?? this.monitorTokens.get(session);

    // Clean up disconnect subscription first to prevent onDisconnected callback
    // from being triggered when we cancel the connection below
    if (transport?.disconnectSubscription) {
      try {
        Log?.debug('disconnect: removing disconnect subscription');
        transport.disconnectSubscription.remove();
        transport.disconnectSubscription = undefined;
      } catch (e) {
        Log?.debug('disconnect: remove disconnect subscription error (ignored): ', e);
      }
    }

    // cancel the notify subscription
    if (transport?.notifySubscription) {
      try {
        Log?.debug(
          'disconnect: removing notify subscription, characteristic: ',
          transport.notifyCharacteristic?.uuid
        );
        transport.notifySubscription.remove();
        transport.notifySubscription = undefined;
      } catch (e) {
        Log?.error('disconnect: remove notify subscription error: ', e);
      }
    }

    // clear the transport cache
    if (!transport || transportCache[session] === transport) {
      delete transportCache[session];
    }
    this.deviceProtocol.delete(session);
    this.probingProtocols.delete(session);
    this.deviceProtocolHints.delete(session);
    this.sessionProtocols.delete(session);
    this.protocolReprobeFailures.delete(session);
    this.protocolV2Assemblers.delete(session);
    this.resetProtocolV2Frames(session);

    // emit the disconnect event
    try {
      this.emitDeviceDisconnect(session, transport?.device?.name, monitorToken);
    } catch (e) {
      Log?.error('resetSession: emit disconnect event error: ', e);
    }
    if (monitorToken !== undefined && this.monitorTokens.get(session) === monitorToken) {
      this.monitorTokens.delete(session);
    }

    await this.runNativeTeardown(session, manager, async () => {
      const operations: Promise<unknown>[] = [];
      if (manager) {
        operations.push(
          this.runBestEffortNativeOperation('disconnect: cancel transaction', () =>
            manager.cancelTransaction(session)
          )
        );
        operations.push(
          this.runBestEffortNativeOperation('disconnect: cancel device connection', () =>
            manager.cancelDeviceConnection(session)
          )
        );
      }
      if (transport?.device) {
        operations.push(
          this.runBestEffortNativeOperation('disconnect: device cancel connection', () =>
            transport.device.cancelConnection()
          )
        );
      }
      await Promise.all(operations);
    });

    // eslint-disable-next-line no-promise-executor-return
    await new Promise<void>(resolve => setTimeout(() => resolve(), 100));
  }

  private async runNativeTeardown(
    uuid: string,
    manager: BlePlxManager | undefined,
    teardown: () => Promise<void>
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const pending = Promise.resolve()
      .then(teardown)
      .catch(error => {
        Log?.debug('BLE native teardown error (ignored): ', error?.message || error);
      });
    try {
      await Promise.race([
        pending,
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, BLE_NATIVE_TEARDOWN_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (timedOut) {
      Log?.error('[ReactNativeBleTransport] BLE native teardown timed out:', uuid);
      if (this.blePlxManager === manager) {
        this.resetPlxManager();
      }
    }
  }

  private runBestEffortNativeOperation(label: string, operation: () => Promise<unknown>) {
    return Promise.resolve()
      .then(operation)
      .catch(error => {
        Log?.debug(`${label} error (ignored): `, error?.message || error);
      });
  }

  private async runLifecycleOperation<T>(rawUuid: string, operation: () => Promise<T>): Promise<T> {
    const uuid = canonicalizeRnBleId(rawUuid);
    const previousOperation = this.lifecycleOperations.get(uuid) ?? Promise.resolve();
    let completeOperation!: () => void;
    const operationGate = new Promise<void>(resolve => {
      completeOperation = resolve;
    });
    const operationTail = previousOperation.catch(() => undefined).then(() => operationGate);
    this.lifecycleOperations.set(uuid, operationTail);

    await previousOperation.catch(() => undefined);
    try {
      return await operation();
    } finally {
      completeOperation();
      if (this.lifecycleOperations.get(uuid) === operationTail) {
        this.lifecycleOperations.delete(uuid);
      }
    }
  }

  async cancel(rawUuid?: string) {
    const uuid = rawUuid !== undefined ? canonicalizeRnBleId(rawUuid) : undefined;
    Log?.debug('transport-react-native transport cancel', uuid);
    this.abortActiveBonding(uuid);
    const pending = this.runPromise;
    const rawDeviceId = this.runPromiseDeviceId;
    const deviceId = rawDeviceId ? canonicalizeRnBleId(rawDeviceId) : null;
    if (pending && (uuid === undefined || deviceId === uuid)) {
      pending.reject(ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled));
      if (this.runPromise === pending) {
        this.runPromise = null;
        this.runPromiseDeviceId = null;
      }
      // A V1 read cannot be safely reused after abandoning its response.
      // Drain native teardown before DeviceCommands releases the operation.
      if (deviceId) await this.disconnect(deviceId);
    }
  }

  /**
   * Android: request the MTU with nothing queued ahead and never close the client while it is
   * outstanding; a link that times out or stays at MTU 23 is dropped.
   */
  private async negotiateAndroidMtu(
    uuid: string,
    manager: BlePlxManager,
    device: Device
  ): Promise<Device> {
    if (!shouldRefreshNegotiatedMtu(device.mtu)) return device;

    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let negotiated = device;
    let failure: string | undefined;
    try {
      negotiated = await Promise.race([
        device.requestMTU(ANDROID_REQUEST_MTU, `${device.id}:mtu:connected:0:${startedAt}`),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(`BLE MTU exchange timeout after ${ANDROID_MTU_EXCHANGE_TIMEOUT_MS}ms`)
            );
          }, ANDROID_MTU_EXCHANGE_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
    Log?.debug(`[ReactNativeBleTransport] BLE MTU exchange ${failure ? 'failed' : 'completed'}`, {
      connectIdSuffix: uuid.slice(-8),
      elapsedMs: Date.now() - startedAt,
      timedOut,
      actual: negotiated.mtu,
      error: failure,
    });
    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    if (!timedOut && !isKnownDefaultMtu(negotiated.mtu)) return negotiated;

    // Counted like a setup timeout so a link that keeps failing reaches the wedged-link guard.
    const resetManager = this.abandonStalledConnection(
      uuid,
      timedOut ? 'mtu-backstop' : 'mtu-default'
    );
    await this.dropAndroidLink(
      uuid,
      manager,
      negotiated,
      timedOut ? 'mtu exchange timeout' : 'default mtu'
    );
    if (resetManager) throw this.createWedgedBleSetupError();
    throw ERRORS.TypedError(
      HardwareErrorCode.BleConnectedError,
      timedOut
        ? 'BLE MTU exchange did not complete, reconnecting on a fresh link'
        : `BLE link stayed at the default MTU ${negotiated.mtu}, reconnecting on a fresh link`
    );
  }

  /** Close the client and wait out the link idle timer so the next connect gets a fresh link. */
  private async dropAndroidLink(
    uuid: string,
    manager: BlePlxManager,
    device: Device,
    reason: string
  ) {
    await this.runNativeTeardown(uuid, manager, async () => {
      await Promise.all([
        this.runBestEffortNativeOperation(`${reason}: cancel manager connection`, () =>
          manager.cancelDeviceConnection(uuid)
        ),
        this.runBestEffortNativeOperation(`${reason}: cancel device connection`, () =>
          device.cancelConnection()
        ),
      ]);
    });

    const startedAt = Date.now();
    while (!this.stopped && Date.now() - startedAt < ANDROID_LINK_DROP_QUIET_MS) {
      await delay(ANDROID_LINK_DROP_POLL_MS);
    }
    Log?.debug('[ReactNativeBleTransport] Android BLE link drop', {
      connectIdSuffix: uuid.slice(-8),
      reason,
      stopped: this.stopped,
    });
  }

  /**
   * Whether this acquire may spend the longer iOS connect budget. The sighting is used up: the
   * retry that follows a timeout gets no new scan, and the device may have left by then. A
   * firmware-install reconnect keeps its short polling cadence.
   */
  private takeIosPresentDeviceSighting(rawUuid: string, skipProtocolProbe?: boolean): boolean {
    if (Platform.OS !== 'ios') return false;
    const uuid = canonicalizeRnBleId(rawUuid);
    const seenAt = this.iosLastAdvertisedAt.get(uuid);
    this.iosLastAdvertisedAt.delete(uuid);
    if (skipProtocolProbe || seenAt === undefined) return false;
    return Date.now() - seenAt <= IOS_PRESENT_DEVICE_WINDOW_MS;
  }

  /** Run a native connect under the JS backstop budget. */
  private async connectWithTimeout<T>(
    uuid: string,
    connect: () => Promise<T>,
    backstopMs = BLE_CONNECT_TIMEOUT_MS
  ): Promise<T> {
    if (this.stopped) throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    const startedAt = Date.now();
    let succeeded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const pending = connect();
    // The abandoned attempt keeps running; swallow its late outcome so it cannot
    // surface as an unhandled rejection after we have already given up on it.
    pending.catch(() => undefined);
    try {
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              ERRORS.TypedError(
                HardwareErrorCode.BleConnectedError,
                `BLE connect timeout after ${backstopMs}ms for ${uuid}`
              )
            );
          }, backstopMs);
        }),
      ]);
      succeeded = true;
      return result;
    } catch (error) {
      if (timedOut || isNativeOperationTimeoutError(error)) {
        const resetManager = this.abandonStalledConnection(
          uuid,
          timedOut ? 'connect-backstop' : 'connect-native'
        );
        if (resetManager) {
          throw this.createWedgedBleSetupError();
        }
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      Log?.debug('[ReactNativeBleTransport] connect completed', {
        connectIdSuffix: uuid.slice(-8),
        elapsedMs: Date.now() - startedAt,
        succeeded,
        backstopExpired: timedOut,
        backstopMs,
      });
    }
  }

  /** Resolve the complete GATT shape under a budget so acquire() always settles. */
  private async resolveCharacteristicsWithTimeout(
    uuid: string,
    device: Device
  ): Promise<ResolvedBleCharacteristics> {
    const startedAt = Date.now();
    let succeeded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const pending = this.resolveCharacteristics(device);
    pending.catch(() => undefined);
    try {
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              ERRORS.TypedError(
                HardwareErrorCode.BleConnectedError,
                `BLE GATT setup timeout after ${BLE_GATT_SETUP_TIMEOUT_MS}ms for ${uuid}`
              )
            );
          }, BLE_GATT_SETUP_TIMEOUT_MS);
        }),
      ]);
      this.connectionSetupTimeoutCounts.delete(uuid);
      succeeded = true;
      return result;
    } catch (error) {
      if (timedOut || isNativeOperationTimeoutError(error)) {
        const resetManager = this.abandonStalledConnection(
          uuid,
          timedOut ? 'gatt-backstop' : 'gatt-native'
        );
        if (resetManager) {
          throw this.createWedgedBleSetupError();
        }
      }
      if (Platform.OS === 'ios' && isIosPeerRemovedPairingInformation(error)) {
        // iOS can report the lost bond on the first GATT operation instead of
        // on the connect. Check it before the generic disconnect mapping: the
        // same native failure may also carry the ble-plx disconnect code.
        throw toIosStaleBondError(error);
      }
      if (isNativeBleDisconnectError(error)) {
        throw toBleDisconnectHardwareError(error);
      }
      if (Platform.OS === 'android' && isMissingGattShapeError(error)) {
        this.androidGattCacheRefreshes.add(uuid);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      Log?.debug('[ReactNativeBleTransport] GATT setup completed', {
        connectIdSuffix: uuid.slice(-8),
        elapsedMs: Date.now() - startedAt,
        succeeded,
        backstopExpired: timedOut,
      });
    }
  }

  /**
   * Give up on a BLE setup operation the native layer did not settle. The abandoned
   * operation still owns native connection/GATT state that can poison the next attempt,
   * so it is cleared here without awaiting the same queue that stopped responding.
   * Returns true when the manager itself was reset so the caller can stop Core retries.
   */
  private abandonStalledConnection(
    uuid: string,
    stage:
      | 'connect-backstop'
      | 'connect-native'
      | 'gatt-backstop'
      | 'gatt-native'
      | 'mtu-backstop'
      | 'mtu-default'
  ): boolean {
    const timeouts = (this.connectionSetupTimeoutCounts.get(uuid) ?? 0) + 1;
    this.connectionSetupTimeoutCounts.set(uuid, timeouts);
    Log?.error('[ReactNativeBleTransport] BLE setup timed out:', uuid, {
      stage,
      setupTimeoutsSinceSuccess: timeouts,
    });

    this.blePlxManager?.cancelDeviceConnection(uuid).catch(() => {
      // Rejects with "Operation was cancelled" while merely connecting — expected.
    });
    const stalled = transportCache[uuid];
    if (stalled) {
      delete transportCache[uuid];
    }
    this.deviceProtocol.delete(uuid);
    this.probingProtocols.delete(uuid);
    this.protocolV2Assemblers.delete(uuid);
    this.resetProtocolV2Frames(uuid);

    if (timeouts >= BLE_CONNECT_TIMEOUT_MANAGER_RESET_THRESHOLD) {
      // BleManager.destroy() force-rejects every promise the native queue abandoned —
      // the only JS-reachable way to settle them — and drops all cached peripherals.
      Log?.error('[ReactNativeBleTransport] BLE setup wedged repeatedly, resetting BLE manager');
      this.resetPlxManager();
      this.connectionSetupTimeoutCounts.delete(uuid);
      return true;
    }
    return false;
  }

  private createWedgedBleSetupError() {
    // PollingTimeout is not retried by connectDeviceForBle and already maps
    // to the App "connection failed" help text.
    return ERRORS.TypedError(HardwareErrorCode.PollingTimeout, BLE_SETUP_WEDGED_MESSAGE);
  }

  private getCachedTransport(uuid: string) {
    const transport = transportCache[uuid];
    if (!transport) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotFound);
    }
    return transport;
  }

  /**
   * Write one packet under a bounded budget. A write that never settles means the
   * peripheral is wedged even though the GATT link still reports connected, so the
   * link is torn down: releasing JS state alone would leave the poisoned peripheral
   * cached and every later call would hang on it again.
   */
  private async writeBlePacket(
    uuid: string,
    data: string,
    write: (payload: string) => Promise<unknown>,
    isCurrentOwner?: () => boolean
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        write(data),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(createWedgedWriteError());
          }, BLE_WRITE_PACKET_TIMEOUT_MS);
        }),
      ]);
      this.writeTimeoutCounts.delete(uuid);
    } catch (error) {
      if (timedOut) {
        // A superseded call's late write must not tear down the link the current
        // call is using; only the owner of the transport may declare it dead.
        if (isCurrentOwner && !isCurrentOwner()) {
          Log?.debug('[ReactNativeBleTransport] stale BLE write timed out, link kept:', uuid);
        } else {
          this.tearDownWedgedLink(uuid);
        }
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Drop a link whose writes stopped completing. The JS state is purged synchronously
   * so the next acquire() cannot reuse the dead transport, while the native teardown is
   * intentionally NOT awaited: it talks to the very layer that just stopped settling
   * promises, so awaiting it could hang exactly like the write it is recovering from.
   */
  private tearDownWedgedLink(uuid: string) {
    const timeouts = (this.writeTimeoutCounts.get(uuid) ?? 0) + 1;
    this.writeTimeoutCounts.set(uuid, timeouts);
    Log?.error('[ReactNativeBleTransport] BLE write timed out, tearing down link:', uuid, {
      consecutiveWriteTimeouts: timeouts,
    });

    this.cancelProtocolV2FrameWrite(uuid, createWedgedWriteError());
    const wedged = transportCache[uuid];
    this.disconnect(uuid).catch(error => {
      Log?.debug('[ReactNativeBleTransport] wedged link teardown failed (ignored):', error);
    });
    if (wedged && transportCache[uuid] === wedged) {
      delete transportCache[uuid];
    }
    this.deviceProtocol.delete(uuid);
    this.probingProtocols.delete(uuid);
    this.protocolV2Assemblers.delete(uuid);
    this.resetProtocolV2Frames(uuid);

    if (timeouts >= BLE_WRITE_TIMEOUT_MANAGER_RESET_THRESHOLD) {
      // Reconnecting reuses the same native peripheral object. When it stays wedged
      // across attempts the poison lives in the BLE manager itself, and only a fresh
      // manager drops every cached peripheral — the JS equivalent of restarting the app.
      Log?.error('[ReactNativeBleTransport] BLE writes wedged repeatedly, resetting BLE manager');
      this.resetPlxManager();
      this.writeTimeoutCounts.delete(uuid);
    }
  }

  private resetPlxManager() {
    if (bleManagerResetPromise) return;
    this.iosLastAdvertisedAt.clear();
    const manager = this.blePlxManager;
    this.blePlxManager = undefined;
    const reason = 'React Native BLE manager reset';
    // Cancel through the manager that started each frame before destroy() drops its queue.
    this.protocolV2FrameWrites.forEach(active => active.cancel(new Error(reason)));
    // Destroying the shared manager invalidates every peripheral it owns. Notify
    // each cached session before clearing generations so Core cannot retain a
    // silently stale connection for an unrelated device.
    Object.entries(transportCache).forEach(([uuid, cachedTransport]) => {
      try {
        cachedTransport.disconnectSubscription?.remove();
      } catch (error) {
        Log?.debug('BLE manager reset disconnect subscription removal failed:', error);
      }
      cachedTransport.disconnectSubscription = undefined;
      try {
        cachedTransport.notifySubscription?.remove();
      } catch (error) {
        Log?.debug('BLE manager reset notify subscription removal failed:', error);
      }
      cachedTransport.notifySubscription = undefined;
      this.rejectProtocolV2Frames(uuid, new Error(reason));
      try {
        this.emitDeviceDisconnect(
          uuid,
          cachedTransport.device?.name,
          cachedTransport.monitorToken ?? this.monitorTokens.get(uuid)
        );
      } catch (error) {
        Log?.debug('BLE manager reset disconnect event failed:', error);
      }
      delete transportCache[uuid];
    });
    this.protocolV2Links.invalidateAllLinks(reason).catch(error => {
      Log?.debug('[ReactNativeBleTransport] BLE manager link invalidation failed:', error);
    });
    this.deviceProtocol.clear();
    this.probingProtocols.clear();
    this.sessionProtocols.clear();
    // Keep transport-lifetime V2 proof so the same endpoint can finish a no-probe
    // firmware reconnect after the native BLE manager is recreated.
    this.protocolReprobeFailures.clear();
    this.silentDetections.clear();
    this.lastV1ProbeFailedWithoutTimeout.clear();
    this.writeTimeoutCounts.clear();
    this.connectionSetupTimeoutCounts.clear();
    this.monitorTokens.clear();
    this.protocolV2Assemblers.clear();
    let reset: Promise<void>;
    try {
      reset = Promise.resolve(manager?.destroy());
    } catch (error) {
      reset = Promise.reject(error);
    }
    bleManagerResetPromise = reset;
    reset.then(
      () => {
        if (bleManagerResetPromise === reset) bleManagerResetPromise = undefined;
      },
      error => {
        Log?.error('[ReactNativeBleTransport] BLE manager destroy failed:', error);
      }
    );
  }

  private createProtocolMismatchError(expected: ProtocolType) {
    // A protocol probe miss alone does not prove that the OS bond is stale.
    // Native authentication/encryption failures are mapped separately.
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed, undefined, {
      expectedProtocol: expected,
    });
  }

  private createProtocolDetectionError() {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed);
  }

  private clearProbeProtocol(uuid: string, protocol: ProtocolType) {
    if (this.probingProtocols.get(uuid) === protocol) {
      this.probingProtocols.delete(uuid);
    }
    if (this.deviceProtocol.get(uuid) === protocol) {
      this.deviceProtocol.delete(uuid);
    }
  }

  /** Protocol to route a call with: confirmed if known, otherwise the one being probed. */
  private getActiveProtocol(rawUuid: string): ProtocolType | undefined {
    const uuid = canonicalizeRnBleId(rawUuid);
    return this.deviceProtocol.get(uuid) ?? this.probingProtocols.get(uuid);
  }

  private async detectProtocol(
    uuid: string,
    expectedProtocol?: ProtocolType,
    protocolHint?: ProtocolType,
    rebuildTransport?: () => Promise<void>,
    options: {
      isKnownLegacyV1Device?: boolean;
      onlyConnectBleDevice?: boolean;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<ProtocolType> {
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }

    // A declared V1 is taken at face value on every platform, as iOS has done
    // since protocol probing arrived: the caller reads the protocol off its own
    // device record, so the probe re-asks a question that is already answered
    // and costs a round trip on every acquire. Expected V2 must still Ping so
    // USB-priority `link disabled` surfaces here instead of as a later unmapped
    // RuntimeError. sessionProtocols is deliberately NOT stamped here: that map
    // records protocols the device actually answered on (it gates the
    // trustSessionProtocol narrowing in forced detection), and this branch has
    // received no response. skipProtocolProbe does not need it either — its only
    // caller is the V2 firmware-install reconnect.
    if (expectedProtocol === 'V1') {
      this.deviceProtocol.set(uuid, 'V1');
      Log?.debug('[ReactNativeBleTransport] protocol selected', {
        deviceId: uuid,
        protocol: 'V1',
        source: 'expected',
      });
      return 'V1';
    }

    if (expectedProtocol === 'V2') {
      if (await this.probeProtocolV2(uuid)) {
        this.deviceProtocol.set(uuid, 'V2');
        this.sessionProtocols.set(uuid, 'V2');
        this.confirmedProtocolV2.add(uuid);
        Log?.debug('[ReactNativeBleTransport] protocol detected', {
          deviceId: uuid,
          protocol: 'V2',
          source: 'expected',
        });
        return 'V2';
      }
      throw this.createProtocolMismatchError(expectedProtocol);
    }

    // Protocol must be actively probed after connection. Name, PID, and descriptors only
    // influence probe order; a V2 hint probes V2 first and falls back to V1.
    const sessionProtocol = this.sessionProtocols.get(uuid);
    const reprobeFailures = this.protocolReprobeFailures.get(uuid) ?? 0;
    const fullProbeOrder: ProtocolType[] =
      protocolHint === 'V2' || this.deviceProtocol.get(uuid) === 'V2' ? ['V2', 'V1'] : ['V1', 'V2'];
    // A device that already answered on a protocol in this session keeps answering on
    // it; while it is rebooting nothing answers at all, so probing the other protocol
    // only adds its timeout to every poll.
    const trustSessionProtocol =
      sessionProtocol !== undefined &&
      !protocolHint &&
      reprobeFailures < PROTOCOL_REPROBE_FALLBACK_ATTEMPTS;
    const probeOrder: ProtocolType[] = trustSessionProtocol ? [sessionProtocol] : fullProbeOrder;

    for (let i = 0; i < probeOrder.length; i += 1) {
      const protocol = probeOrder[i];
      if (i > 0) {
        // Reset subscriptions and buffers after a failed probe before trying another protocol.
        await this.resetProbeStateAfterProtocolProbe(uuid, probeOrder[i - 1]);
        if (!transportCache[uuid]) {
          if (!rebuildTransport) {
            throw ERRORS.TypedError(HardwareErrorCode.TransportNotFound);
          }
          await rebuildTransport();
        }
      }
      this.lastV1ProbeFailedWithoutTimeout.delete(uuid);
      let detected =
        protocol === 'V1' ? await this.probeProtocolV1(uuid) : await this.probeProtocolV2(uuid);
      if (!detected && protocol === 'V1' && !this.lastV1ProbeFailedWithoutTimeout.has(uuid)) {
        detected = await this.wakeSilentProtocolV1Device(
          uuid,
          probeOrder,
          rebuildTransport,
          options
        );
      }
      if (detected) {
        this.deviceProtocol.set(uuid, protocol);
        this.sessionProtocols.set(uuid, protocol);
        if (protocol === 'V2') {
          this.confirmedProtocolV2.add(uuid);
        }
        this.protocolReprobeFailures.delete(uuid);
        this.silentDetections.delete(uuid);
        Log?.debug('[ReactNativeBleTransport] protocol detected', {
          deviceId: uuid,
          protocol,
          source: 'probe',
        });
        return protocol;
      }
    }

    // Arms the wake for the next detection without re-arming one that was already spent.
    if (!this.silentDetections.has(uuid)) this.silentDetections.set(uuid, 'silent');

    if (trustSessionProtocol) {
      // Still silent on its own protocol: count it, and let the streak expire the
      // shortcut so a device that genuinely switched protocols is found again.
      this.protocolReprobeFailures.set(uuid, reprobeFailures + 1);
    } else {
      this.protocolReprobeFailures.delete(uuid);
    }

    this.deviceProtocol.delete(uuid);
    this.probingProtocols.delete(uuid);
    throw this.createProtocolDetectionError();
  }

  /**
   * A sleeping Classic / Classic 1S (or one stuck on a PIN/menu `protectWaitKey()` screen) keeps
   * serving BLE connect/GATT/MTU from its BLE co-processor while the main MCU runs `msg_read_tiny()`
   * and silently drops `GetFeatures`/`Ping`, accepting only `Initialize` (on both Android and iOS).
   *
   * Read-only `GetFeatures` always runs first so an awake device (including an unlocked hidden
   * wallet) never loses its session. Only after `GetFeatures` times out silently — and never for
   * connection-only acquires (`onlyConnectBleDevice`), cancelled acquires, or V2-first probes — do
   * we spend a single `Initialize` wake:
   * - Known legacy V1 BLE names (`K####`, `BixinKey*`, `T####`, `Touch *`, `Pro XXXX`, `S8`) wake
   *   in the same attempt before burning 10s on Protocol V2 `Ping`.
   * - Other/unnamed endpoints wake after a previous detection was fully silent.
   *
   * Any valid Protocol V1 reply (`Features` on Classic 3.12 or `Failure(ActionCancelled)` on
   * Classic 1S 3.21 `enter_sleep()`) immediately confirms V1 without an extra round trip. If the
   * firmware wakes silently (timeout), we follow up with one `GetFeatures` probe. If the native
   * write never started (`OperationStartFailed`), the wake stays armed for the next retry.
   */
  private async wakeSilentProtocolV1Device(
    uuid: string,
    probeOrder: ProtocolType[],
    rebuildTransport?: () => Promise<void>,
    options: {
      isKnownLegacyV1Device?: boolean;
      onlyConnectBleDevice?: boolean;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<boolean> {
    if (
      options.onlyConnectBleDevice ||
      probeOrder[0] !== 'V1' ||
      this.silentDetections.get(uuid) === 'woken' ||
      (!options.isKnownLegacyV1Device && this.silentDetections.get(uuid) !== 'silent')
    ) {
      return false;
    }
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    }

    // Retire the timed-out GetFeatures monitor generation so a delayed partial/full reply
    // from GetFeatures cannot collide with the Initialize wake.
    await this.resetProbeStateAfterProtocolProbe(uuid, 'V1');
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    }
    if (!transportCache[uuid] && rebuildTransport) {
      await rebuildTransport();
      if (options.abortSignal?.aborted) {
        throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
      }
      if (this.stopped) {
        throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
      }
    }

    const previousSilentState = this.silentDetections.get(uuid);
    this.silentDetections.set(uuid, 'woken');
    Log?.debug('[ReactNativeBleTransport] sending Protocol V1 Initialize wake', {
      connectIdSuffix: uuid.slice(-8),
      source: options.isKnownLegacyV1Device ? 'legacy-v1-name' : 'silent-retry',
    });

    let answeredV1 = false;
    try {
      this.probingProtocols.set(uuid, 'V1');
      const response = await this.callProtocolV1(
        uuid,
        'Initialize',
        {},
        { timeoutMs: PROTOCOL_PROBE_TIMEOUT_MS }
      );
      answeredV1 = typeof response?.type === 'string';
    } catch (error) {
      if (error instanceof Error && this.unstartedWriteErrors.has(error)) {
        if (previousSilentState) {
          this.silentDetections.set(uuid, previousSilentState);
        } else {
          this.silentDetections.delete(uuid);
        }
      }
      if (
        shouldRethrowProtocolProbeError(error) ||
        (error instanceof Error && this.monitorTimeoutErrors.has(error))
      ) {
        throw error;
      }
    } finally {
      this.clearProbeProtocol(uuid, 'V1');
    }

    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    }
    if (answeredV1) {
      return true;
    }
    await this.resetProbeStateAfterProtocolProbe(uuid, 'V1');
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected);
    }
    return this.probeProtocolV1(uuid);
  }

  private async resetProbeStateAfterProtocolProbe(uuid: string, protocol: ProtocolType) {
    const transport = transportCache[uuid];
    await this.protocolV2Links.invalidateLink(
      uuid,
      `Reset notify state after Protocol ${protocol} probe`
    );
    this.protocolV2Assemblers.get(uuid)?.reset();
    this.resetProtocolV2Frames(uuid);
    if (this.runPromise) {
      const error = ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise);
      this.runPromise.reject(error);
      this.runPromise = null;
    }

    if (!transport) return;

    const previousNotifyTransactionId = transport.notifyTransactionId;
    if (this.monitorTokens.get(uuid) === transport.monitorToken) {
      this.monitorTokens.delete(uuid);
    }
    transport.notifySubscription?.remove();
    transport.notifySubscription = undefined;
    if (previousNotifyTransactionId) {
      try {
        await this.blePlxManager?.cancelTransaction(previousNotifyTransactionId);
      } catch (error) {
        Log?.debug(
          `[ReactNativeBleTransport] cancel notify after Protocol ${protocol} probe failed:`,
          error?.message || error
        );
      }
    }

    const monitorToken = this.nextMonitorToken;
    this.nextMonitorToken += 1;
    const notifyTransactionId = `${uuid}:notify:${monitorToken}`;
    transport.monitorToken = monitorToken;
    transport.notifyTransactionId = notifyTransactionId;
    this.monitorTokens.set(uuid, monitorToken);
    transport.notifySubscription = this._monitorCharacteristic(
      transport.notifyCharacteristic,
      uuid,
      monitorToken,
      notifyTransactionId
    );
    if (Platform.OS === 'ios') {
      await new Promise<void>(resolve => {
        setTimeout(resolve, IOS_NOTIFY_READY_DELAY_MS);
      });
    }
  }

  private async probeProtocolV1(uuid: string) {
    if (!this._messages) {
      return false;
    }

    try {
      this.lastV1ProbeFailedWithoutTimeout.delete(uuid);
      this.probingProtocols.set(uuid, 'V1');
      // GetFeatures identifies Protocol V1 without resetting an existing wallet
      // session before Core has a chance to restore a hidden wallet.
      await this.callProtocolV1(uuid, 'GetFeatures', {}, { timeoutMs: PROTOCOL_PROBE_TIMEOUT_MS });
      this.probingProtocols.delete(uuid);
      return true;
    } catch (error) {
      this.clearProbeProtocol(uuid, 'V1');
      Log?.debug('[ReactNativeBleTransport] Protocol V1 GetFeatures probe failed:', error);
      if (
        shouldRethrowProtocolProbeError(error) ||
        (error instanceof Error && this.monitorTimeoutErrors.has(error))
      ) {
        throw error;
      }
      if ((error as { errorCode?: unknown })?.errorCode !== HardwareErrorCode.BleTimeoutError) {
        this.lastV1ProbeFailedWithoutTimeout.add(uuid);
      }
      return false;
    }
  }

  private async probeProtocolV2(uuid: string) {
    if (!this._messages || !this._messagesV2) {
      return false;
    }

    this.probingProtocols.set(uuid, 'V2');
    this.protocolV2Assemblers.get(uuid)?.reset();
    try {
      const detected = await probeProtocolV2Helper({
        call: (name: string, data: Record<string, unknown>, options?: TransportCallOptions) =>
          this.callProtocolV2(uuid, name, data, options),
        timeoutMs: PROTOCOL_V2_PROBE_TIMEOUT_MS,
        logger: Log,
        logPrefix: 'ProtocolV2 RN-BLE',
        onProbeFailed: () => {
          this.protocolV2Assemblers.get(uuid)?.reset();
          this.resetProtocolV2Frames(uuid);
        },
        shouldRethrow: shouldRethrowProtocolProbeError,
      });
      if (!detected) {
        this.clearProbeProtocol(uuid, 'V2');
      } else {
        this.probingProtocols.delete(uuid);
      }
      return detected;
    } catch (error) {
      this.clearProbeProtocol(uuid, 'V2');
      throw error;
    }
  }

  private handleProtocolV2Notification(uuid: string, monitorToken: number, data: Uint8Array) {
    try {
      if (this.monitorTokens.get(uuid) !== monitorToken) return;

      if (data.length === 0) return;

      const assembler = this.protocolV2Assemblers.get(uuid);
      if (!assembler) return;

      for (const frameData of assembler.drain(data)) {
        this.resolveProtocolV2Frame(uuid, frameData);
      }
    } catch (error) {
      Log?.debug('[ReactNativeBleTransport] Protocol V2 notification error:', error);
      const notifyError = ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
      this.rejectProtocolV2Frames(uuid, notifyError);
      this.protocolV2Links
        .invalidateLink(uuid, `Protocol V2 notification error: ${error}`)
        .catch(invalidateError =>
          Log?.debug(
            '[ReactNativeBleTransport] Protocol V2 notify cleanup failed:',
            invalidateError
          )
        );
    }
  }

  private getProtocolV2FrameQueue(uuid: string) {
    let queue = this.protocolV2FrameQueues.get(uuid);
    if (!queue) {
      queue = [];
      this.protocolV2FrameQueues.set(uuid, queue);
    }
    return queue;
  }

  private resolveProtocolV2Frame(uuid: string, frame: Uint8Array) {
    const framePromise = this.protocolV2FramePromises.get(uuid);
    if (framePromise) {
      framePromise.resolve(frame);
      this.protocolV2FramePromises.delete(uuid);
      return;
    }
    this.getProtocolV2FrameQueue(uuid).push(frame);
  }

  private resetProtocolV2Frames(uuid: string) {
    this.rejectProtocolV2Frames(uuid, new Error(`Protocol V2 frame state reset for ${uuid}`));
  }

  private rejectProtocolV2Frames(uuid: string, error: Error) {
    this.protocolV2FrameQueues.delete(uuid);
    const framePromise = this.protocolV2FramePromises.get(uuid);
    if (framePromise) {
      this.protocolV2FramePromises.delete(uuid);
      framePromise.reject(error);
    }
  }

  private async readProtocolV2Frame(uuid: string) {
    const queuedFrame = this.getProtocolV2FrameQueue(uuid).shift();
    if (queuedFrame) {
      return queuedFrame;
    }

    const framePromise = createDeferred<Uint8Array>();
    this.protocolV2FramePromises.set(uuid, framePromise);
    try {
      return await framePromise.promise;
    } finally {
      if (this.protocolV2FramePromises.get(uuid) === framePromise) {
        this.protocolV2FramePromises.delete(uuid);
      }
    }
  }

  private async writeProtocolV2Packet(
    uuid: string,
    transport: BleTransport,
    base64: string,
    context: ProtocolV2CallContext,
    assertCurrentGeneration: () => void
  ) {
    const shouldUseWriteWithResponse = shouldWriteProtocolV2WithResponse({
      platform: Platform.OS,
      highThroughput: context.highThroughput,
      requestedWithResponse: context.writeWithResponse,
      characteristic: transport.writeCharacteristic,
    });
    let attempt = 0;
    for (;;) {
      assertCurrentGeneration();
      if (context.signal.aborted) {
        throw new Error(`Protocol V2 BLE write aborted for ${context.messageName}`);
      }
      try {
        await this.writeBlePacket(
          uuid,
          base64,
          payload =>
            shouldUseWriteWithResponse
              ? transport.writeCharacteristic.writeWithResponse(payload)
              : transport.writeCharacteristic.writeWithoutResponse(payload),
          // Same rule as Protocol V1: a write from a superseded generation must not
          // tear down the link that the current generation is using.
          () => {
            try {
              assertCurrentGeneration();
              return !context.signal.aborted;
            } catch {
              return false;
            }
          }
        );
        assertCurrentGeneration();
        return;
      } catch (error) {
        if (isNativeBleDisconnectError(error)) {
          throw toBleDisconnectHardwareError(error);
        }
        if (
          getFirmwareUploadWriteRetryType(error) !== 'congested' ||
          attempt >= FIRMWARE_UPLOAD_WRITE_MAX_RETRIES
        ) {
          throw error;
        }
        const delayMs = resolveFirmwareUploadRetryDelay(attempt);
        attempt += 1;
        Log?.debug('[ReactNativeBleTransport] Protocol V2 congested write retry:', {
          name: context.messageName,
          attempt,
          delayMs,
        });
        await delay(delayMs);
      }
    }
  }

  private async writeProtocolV2Frame(
    uuid: string,
    transport: BleTransport,
    frame: Uint8Array,
    context: ProtocolV2CallContext,
    assertCurrentGeneration: () => void
  ) {
    const tuning = getProtocolV2BleTuning();
    const packetCapacity = resolveProtocolV2PacketCapacity({
      platform: Platform.OS,
      iosPacketLength: tuning.iosPacketLength,
      androidPacketLength: tuning.androidPacketLength,
      mtu: transport.mtuSize,
    });
    const perf = this.getProtocolV2FileWritePerf(uuid, context);
    const startedAt = perf ? nowMs() : 0;
    const nativeFrameWriter =
      frame.length > packetCapacity
        ? this.resolveProtocolV2NativeFrameWriter(transport, context, tuning.nativeFrameWrite)
        : undefined;
    perf?.startFrame(nativeFrameWriter ? 'native-frame' : 'per-packet');
    if (nativeFrameWriter) {
      await this.writeProtocolV2NativeFrame(
        uuid,
        transport,
        nativeFrameWriter,
        frame,
        packetCapacity,
        context,
        assertCurrentGeneration
      );
    } else {
      await writeProtocolV2BleFrame({
        frame,
        packetCapacity,
        assertActive: assertCurrentGeneration,
        signal: context.signal,
        abortMessage: `Protocol V2 BLE write aborted for ${context.messageName}`,
        wait: delay,
        writePacket: async packet => {
          const packetStartedAt = perf ? nowMs() : 0;
          await this.writeProtocolV2Packet(
            uuid,
            transport,
            Buffer.from(packet).toString('base64'),
            context,
            assertCurrentGeneration
          );
          perf?.recordPacket(nowMs() - packetStartedAt);
        },
      });
    }
    perf?.recordFrame(frame.length, Math.ceil(frame.length / packetCapacity), nowMs() - startedAt);
  }

  /**
   * The native frame write only replaces the per-packet loop where its JS<->native round trips
   * dominate: multi-packet (checked by the caller) high-throughput frames written without response.
   */
  private resolveProtocolV2NativeFrameWriter(
    transport: BleTransport,
    context: Pick<ProtocolV2CallContext, 'highThroughput' | 'writeWithResponse'>,
    nativeFrameWrite: boolean
  ): ProtocolV2NativeFrameWriter | undefined {
    if (!context.highThroughput || !nativeFrameWrite) return undefined;
    if (
      shouldWriteProtocolV2WithResponse({
        platform: Platform.OS,
        highThroughput: context.highThroughput,
        requestedWithResponse: context.writeWithResponse,
        characteristic: transport.writeCharacteristic,
      })
    ) {
      return undefined;
    }
    if (typeof transport.writeCharacteristic.id !== 'number') return undefined;
    return getProtocolV2NativeFrameWriter(this.blePlxManager);
  }

  /**
   * Writes one frame with a single native call that sends its packets in order without response.
   * Nothing here retries it: a resend could duplicate bytes the device already received. The
   * native transaction is cancelled on abort, watchdog expiry and link teardown so the native
   * side stops writing a frame nobody waits for any more; a generation change detected after
   * the frame completes still fails the write.
   */
  private async writeProtocolV2NativeFrame(
    uuid: string,
    transport: BleTransport,
    manager: ProtocolV2NativeFrameWriter,
    frame: Uint8Array,
    packetCapacity: number,
    context: ProtocolV2CallContext,
    assertCurrentGeneration: () => void
  ) {
    const abortMessage = `Protocol V2 BLE write aborted for ${context.messageName}`;
    assertCurrentGeneration();
    if (context.signal.aborted) {
      throw new Error(abortMessage);
    }

    this.protocolV2FrameWriteCounter += 1;
    const transactionId = `${uuid}:v2frame:${context.generation}:${this.protocolV2FrameWriteCounter}`;
    let cancelError: Error | undefined;
    let rejectCancelled: (error: Error) => void = () => undefined;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject;
    });
    const active: ActiveProtocolV2FrameWrite = {
      generation: context.generation,
      cancel: error => {
        if (cancelError) return;
        cancelError = error;
        if (this.protocolV2FrameWrites.get(uuid) === active) {
          this.protocolV2FrameWrites.delete(uuid);
        }
        rejectCancelled(error);
        this.cancelNativeTransaction(manager, transactionId);
      },
    };
    // Same rule as writeBlePacket: a superseded generation must not tear down the current link.
    const isCurrentOwner = () => {
      try {
        assertCurrentGeneration();
        return !context.signal.aborted;
      } catch {
        return false;
      }
    };
    const onAbort = () => active.cancel(new Error(abortMessage));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const nativeWrite = Promise.resolve(
        manager.writeCharacteristicWithoutResponseFrame(
          transport.writeCharacteristic.id,
          Buffer.from(frame).toString('base64'),
          packetCapacity,
          transactionId
        )
      );
      // A cancelled or timed-out frame still settles natively later; that outcome is ignored.
      nativeWrite.catch(() => undefined);
      this.protocolV2FrameWrites.set(uuid, active);
      context.signal.addEventListener('abort', onAbort);
      timer = setTimeout(() => {
        const owner = isCurrentOwner();
        active.cancel(createWedgedWriteError());
        if (owner) {
          this.tearDownWedgedLink(uuid);
        } else {
          Log?.debug('[ReactNativeBleTransport] stale BLE frame write timed out, link kept');
        }
      }, BLE_WRITE_PACKET_TIMEOUT_MS);
      await Promise.race([nativeWrite, cancelled]);
    } catch (error) {
      if (cancelError) throw cancelError;
      if (isNativeBleDisconnectError(error)) {
        throw toBleDisconnectHardwareError(error);
      }
      throw ERRORS.TypedError(
        HardwareErrorCode.BleWriteCharacteristicError,
        getNativeBleErrorReason(error)
      );
    } finally {
      if (timer) clearTimeout(timer);
      context.signal.removeEventListener('abort', onAbort);
      if (this.protocolV2FrameWrites.get(uuid) === active) {
        this.protocolV2FrameWrites.delete(uuid);
      }
    }

    this.writeTimeoutCounts.delete(uuid);
    try {
      assertCurrentGeneration();
    } catch (error) {
      active.cancel(error instanceof Error ? error : new Error(String(error)));
    }
    if (cancelError) throw cancelError;
  }

  /** Stops the native frame write in flight on `uuid`, optionally only one of `generation`. */
  private cancelProtocolV2FrameWrite(uuid: string, error: Error, generation?: number) {
    const active = this.protocolV2FrameWrites.get(uuid);
    if (!active || (generation !== undefined && active.generation !== generation)) return;
    active.cancel(error);
  }

  private cancelNativeTransaction(manager: BlePlxManager, transactionId: string) {
    const logFailure = (error: unknown) =>
      Log?.debug('[ReactNativeBleTransport] Protocol V2 frame write cancellation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    try {
      Promise.resolve(manager.cancelTransaction(transactionId)).catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  }

  private getProtocolV2FileWritePerf(uuid: string, context: ProtocolV2CallContext) {
    return context.messageName === 'FilesystemFileWrite'
      ? this.protocolV2FileWritePerfs.get(uuid)
      : undefined;
  }

  /** Returns true the first time `signature` is seen for `uuid` on this link. */
  private markProtocolV2LogSignature(uuid: string, signature: string): boolean {
    const signatures = this.protocolV2HighVolumeLogSignatures.get(uuid) ?? new Set<string>();
    if (signatures.has(signature)) return false;
    signatures.add(signature);
    this.protocolV2HighVolumeLogSignatures.set(uuid, signatures);
    return true;
  }

  private async callProtocolV2(
    uuid: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    if (!this._messages || !this._messagesV2) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    const isProtocolProbe = this.probingProtocols.get(uuid) === 'V2';
    const callOptions = options;
    const highThroughputWrite = isProtocolV2HighThroughputCall(name);

    if (highThroughputWrite) {
      await this.ensureProtocolV2HighThroughputMtu(uuid);
      const tuning = getProtocolV2BleTuning();
      const currentTransport = this.getCachedTransport(uuid);
      const writeWithResponse = shouldWriteProtocolV2WithResponse({
        platform: Platform.OS,
        highThroughput: true,
        requestedWithResponse: options?.writeWithResponse,
        characteristic: currentTransport.writeCharacteristic,
      });
      const packetCapacity = resolveProtocolV2PacketCapacity({
        platform: Platform.OS,
        iosPacketLength: tuning.iosPacketLength,
        androidPacketLength: tuning.androidPacketLength,
        mtu: currentTransport.mtuSize,
      });
      const writeMode = writeWithResponse ? 'withResponse' : 'withoutResponse';
      const logSignature = `${name}:${writeMode}:${String(
        currentTransport.mtuSize
      )}:${packetCapacity}`;
      if (this.markProtocolV2LogSignature(uuid, logSignature)) {
        Log?.debug('[ReactNativeBleTransport] Protocol V2 high-volume write configured', {
          name,
          writeMode,
          reportedMtu: currentTransport.mtuSize,
          packetCapacity,
        });
      }
      const frameWriteMode: ProtocolV2FrameWriteMode = this.resolveProtocolV2NativeFrameWriter(
        currentTransport,
        { highThroughput: true, writeWithResponse: options?.writeWithResponse },
        tuning.nativeFrameWrite
      )
        ? 'native-frame'
        : 'per-packet';
      if (this.markProtocolV2LogSignature(uuid, `frameWriteMode:${frameWriteMode}`)) {
        Log?.debug('[ReactNativeBleTransport] Protocol V2 frame write mode', {
          platform: Platform.OS,
          mode: frameWriteMode,
          nativeFrameWrite: tuning.nativeFrameWrite,
          nativeFrameWriteSupported: !!getProtocolV2NativeFrameWriter(this.blePlxManager),
          packetCapacity,
        });
      }
    }

    if (highThroughputWrite) {
      await this.enableAndroidHighConnectionPriority(uuid);
    }

    const fileWritePerf =
      name === 'FilesystemFileWrite' && options?.fileWritePipeline
        ? createProtocolV2FileWritePerf()
        : undefined;
    if (fileWritePerf) {
      this.protocolV2FileWritePerfs.set(uuid, fileWritePerf);
    }
    let fileWriteOk = false;

    try {
      const response = await this.protocolV2Links.call(
        uuid,
        () => this.createProtocolV2Adapter(uuid),
        name,
        data,
        callOptions
      );
      fileWriteOk = response.type !== 'Failure';
      return response;
    } catch (e) {
      Log?.error('[ReactNativeBleTransport] Protocol V2 call error:', e);
      if (
        !isProtocolProbe &&
        e?.errorCode === HardwareErrorCode.BleTimeoutError &&
        !this.monitorTokens.has(uuid)
      ) {
        // The failed link has finished invalidating. Disconnect outside that
        // callback to avoid waiting on its own invalidation or acquire lock.
        await this.runLifecycleOperation(uuid, async () => {
          // A queued timeout leaves its active monitor intact; a newer acquire
          // may also have installed one while cleanup waited for the lifecycle lock.
          if (!this.monitorTokens.has(uuid)) await this.disconnectUnlocked(uuid);
        });
      }
      throw e;
    } finally {
      if (highThroughputWrite) {
        this.scheduleAndroidBalancedConnectionPriority(uuid);
      }
      if (fileWritePerf) {
        if (this.protocolV2FileWritePerfs.get(uuid) === fileWritePerf) {
          this.protocolV2FileWritePerfs.delete(uuid);
        }
        Log?.debug(
          '[ReactNativeBleTransport] FileWrite perf',
          fileWritePerf.summarize(fileWriteOk)
        );
      }
    }
  }

  private async ensureProtocolV2HighThroughputMtu(uuid: string) {
    const transport = this.getCachedTransport(uuid);
    if (!shouldRefreshNegotiatedMtu(transport.mtuSize)) return;

    const { device: refreshedDevice } = await requestNegotiatedMtu(
      transport.device,
      'highThroughput',
      1,
      transactionId => this.blePlxManager?.cancelTransaction(transactionId)
    );
    transport.device = refreshedDevice;
    transport.mtuSize =
      typeof refreshedDevice.mtu === 'number' ? refreshedDevice.mtu : transport.mtuSize;

    if (shouldRefreshNegotiatedMtu(transport.mtuSize)) {
      throw ERRORS.TypedError(
        HardwareErrorCode.BleConnectedError,
        `Protocol V2 high-throughput BLE MTU unavailable: ${String(transport.mtuSize)}`
      );
    }
  }

  private clearAndroidPriorityResetTimer(uuid: string) {
    const timerId = this.androidPriorityResetTimers.get(uuid);
    if (timerId !== undefined) {
      clearTimeout(timerId);
      this.androidPriorityResetTimers.delete(uuid);
    }
  }

  private async enableAndroidHighConnectionPriority(uuid: string) {
    if (Platform.OS !== 'android') return;

    this.clearAndroidPriorityResetTimer(uuid);
    if (this.androidHighPriorityDevices.has(uuid)) return;
    if (!shouldRequestAndroidHighConnectionPriority()) {
      if (this.markProtocolV2LogSignature(uuid, 'androidPriority:peripheral')) {
        Log?.debug('[ReactNativeBleTransport] Android BLE connection priority left to peripheral', {
          apiLevel: Platform.Version,
          setting: protocolV2BleTuning.androidHighConnectionPriority,
        });
      }
      return;
    }

    const transport = transportCache[uuid];
    if (!transport) return;

    try {
      transport.device = await transport.device.requestConnectionPriority(ConnectionPriority.High);
      this.androidHighPriorityDevices.add(uuid);
      Log?.debug('[ReactNativeBleTransport] Android BLE connection priority changed', {
        priority: 'high',
      });
    } catch (error) {
      Log?.debug('[ReactNativeBleTransport] Android BLE high priority request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private scheduleAndroidBalancedConnectionPriority(uuid: string) {
    if (Platform.OS !== 'android' || !this.androidHighPriorityDevices.has(uuid)) return;

    this.clearAndroidPriorityResetTimer(uuid);
    const timerId = setTimeout(() => {
      this.androidPriorityResetTimers.delete(uuid);
      this.restoreAndroidConnectionPriority(uuid, transportCache[uuid]).catch(error =>
        Log?.debug('[ReactNativeBleTransport] Android BLE priority restore failed', error)
      );
    }, ANDROID_HIGH_PRIORITY_IDLE_MS);
    this.androidPriorityResetTimers.set(uuid, timerId);
  }

  private async restoreAndroidConnectionPriority(uuid: string, transport?: BleTransport) {
    this.clearAndroidPriorityResetTimer(uuid);
    if (Platform.OS !== 'android' || !this.androidHighPriorityDevices.delete(uuid) || !transport) {
      return;
    }

    try {
      transport.device = await transport.device.requestConnectionPriority(
        ConnectionPriority.Balanced
      );
      Log?.debug('[ReactNativeBleTransport] Android BLE connection priority changed', {
        priority: 'balanced',
      });
    } catch (error) {
      Log?.debug('[ReactNativeBleTransport] Android BLE balanced priority request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private createProtocolV2Adapter(uuid: string) {
    const generation = this.monitorTokens.get(uuid) ?? 0;
    const assertCurrentGeneration = () => {
      if (this.monitorTokens.get(uuid) !== generation) {
        throw new Error(`Protocol V2 monitor generation changed for ${uuid}`);
      }
    };

    return {
      router: PROTOCOL_V2_CHANNEL_BLE_UART,
      maxFrameBytes: PROTOCOL_V2_BLE_FRAME_MAX_BYTES,
      generation,
      prepareCall: () => {
        assertCurrentGeneration();
        this.protocolV2Assemblers.get(uuid)?.reset();
        this.resetProtocolV2Frames(uuid);
      },
      writeFrame: async (frame: Uint8Array, context: ProtocolV2CallContext) => {
        assertCurrentGeneration();
        const currentTransport = this.getCachedTransport(uuid);
        await this.writeProtocolV2Frame(
          uuid,
          currentTransport,
          frame,
          context,
          assertCurrentGeneration
        );
      },
      readFrame: async (context: ProtocolV2CallContext) => {
        assertCurrentGeneration();
        const perf = this.getProtocolV2FileWritePerf(uuid, context);
        const startedAt = perf ? nowMs() : 0;
        const rxFrame = await this.readProtocolV2Frame(uuid);
        perf?.recordReadWait(nowMs() - startedAt);
        if (!(rxFrame instanceof Uint8Array)) {
          throw new Error('Protocol V2 response is not Uint8Array');
        }
        return rxFrame;
      },
      reset: (reason: string) => {
        // The frame belongs to this link even after a newer monitor generation took over.
        this.cancelProtocolV2FrameWrite(uuid, new Error(reason), generation);
        if (this.monitorTokens.get(uuid) !== generation) return;
        this.protocolV2Assemblers.get(uuid)?.reset();
        this.rejectProtocolV2Frames(uuid, new Error(reason));
      },
      logger: Log,
      logPrefix: 'ProtocolV2 RN-BLE',
      createTimeoutError: (messageName: string, timeout: number) =>
        ERRORS.TypedError(
          HardwareErrorCode.BleTimeoutError,
          `BLE response timeout after ${timeout}ms for ${messageName}`
        ),
    };
  }

  getProtocolType(path: string): ProtocolType | undefined {
    return this.getActiveProtocol(path);
  }
}
