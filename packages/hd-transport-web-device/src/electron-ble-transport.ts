import transport, {
  PROTOCOL_V1_MESSAGE_HEADER_SIZE,
  PROTOCOL_V2_BLE_FRAME_MAX_BYTES,
  PROTOCOL_V2_CHANNEL_BLE_UART,
  ProtocolV2FrameAssembler,
  ProtocolV2LinkManager,
  TRANSPORT_EVENT,
  bytesToHex,
  detectProtocolV2LinkDisabledError,
  hexToBytes,
  isProtocolV2LinkDisabledError,
  probeProtocolV2 as probeProtocolV2Helper,
  writeProtocolV2BleFrame,
} from '@onekeyfe/hd-transport';
import {
  EBleDisconnectReason,
  ERRORS,
  HardwareErrorCode,
  HardwareErrorCodeMessage,
  createDeferred,
  isHeaderChunk,
  isLegacyProtocolV1BleName,
  isPro2FamilyBleName,
} from '@onekeyfe/hd-shared';

import { resolveBlePacketCapacity } from './ble-packet-capacity';

import type { Deferred } from '@onekeyfe/hd-shared';
import type {
  DesktopAPI,
  NobleBleIpcErrorResponse,
  NobleBleWriteOptions,
} from '@onekeyfe/hd-transport-electron';
import type {
  AcquireInput,
  OneKeyDeviceInfo,
  ProtocolType,
  ProtocolV2CallContext,
  TransportCallOptions,
  TransportReleaseOptions,
} from '@onekeyfe/hd-transport';
import type EventEmitter from 'events';

const { parseTransportConfigure, ProtocolV1, check } = transport;

declare global {
  interface Window {
    desktopApi?: DesktopAPI;
  }
}

export type BleAcquireInput = {
  uuid: string;
  forceCleanRunPromise?: boolean;
  expectedProtocol?: ProtocolType;
  protocolHint?: ProtocolType;
  onlyConnectBleDevice?: boolean;
  abortSignal?: AbortSignal;
};

interface PacketProcessResult {
  isComplete: boolean;
  completePacket?: string;
  error?: string;
}

const toBleDescriptor = (
  device: { id: string; name: string | null; bleColorCode?: string },
  protocolType?: ProtocolType
): OneKeyDeviceInfo =>
  ({
    id: device.id,
    name: device.name,
    path: device.id,
    debug: false,
    commType: 'electron-ble',
    ...(device.bleColorCode ? { bleColorCode: device.bleColorCode } : {}),
    ...(protocolType ? { protocolType } : {}),
  } as OneKeyDeviceInfo);

const invokeNobleBle = async <T>(request: Promise<T>): Promise<T> => {
  const response = await (request as Promise<T | NobleBleIpcErrorResponse>);
  if (
    response &&
    typeof response === 'object' &&
    'type' in response &&
    response.type === 'NobleBleIpcError' &&
    'success' in response &&
    response.success === false &&
    'error' in response
  ) {
    return Promise.reject(response.error);
  }
  return response as T;
};

const BLE_PACKET_SIZE_FALLBACK = 192;
const BLE_PACKET_SIZE_MAXIMUM = 244;
const BLE_WRITE_DELAY_MS = 5;
const PROTOCOL_PROBE_TIMEOUT_MS = 3000;
const PROTOCOL_V2_PROBE_TIMEOUT_MS = 5000;

const isSilentWindowsPairingNoResponse = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { errorCode?: unknown; params?: unknown };
  const code = candidate.errorCode;
  if (code !== HardwareErrorCode.BleDeviceBondError && code !== HardwareErrorCode.BleBondInvalid) {
    return false;
  }
  const { params } = candidate;
  if (!params || typeof params !== 'object') {
    return false;
  }
  const { phase, platform, stage, reason, nativeErrorMessage } = params as Record<string, unknown>;
  if (phase !== 'pairing' || platform !== 'win32' || stage !== 'write') {
    return false;
  }
  if (typeof nativeErrorMessage === 'string' && nativeErrorMessage.length > 0) {
    return false;
  }
  return reason === 'pairing_no_response' || reason === 'stale_bond';
};

const shouldRethrowElectronProtocolProbeError = (error: unknown, isLastProbe = false): boolean => {
  if (isProtocolV2LinkDisabledError(error)) {
    return true;
  }
  // A Windows write loop that received no notification without any native error
  // happens when a V2-only device ignores the initial V1 probe; allow fallback
  // to the alternate protocol on the same link. Confirmed pairing errors carry
  // native evidence and remain terminal. If this is the last remaining probe,
  // preserve the silent 715/724 so Core can show re-pair instead of retrying
  // TransportProtocolProbeFailed.
  if (isSilentWindowsPairingNoResponse(error)) {
    return isLastProbe;
  }
  const code = (error as { errorCode?: unknown })?.errorCode;
  // Pairing rejections, disconnects, and missing GATT state are link failures rather than
  // evidence of a protocol mismatch. Rethrow them instead of entering wake or probing V2.
  return (
    code === HardwareErrorCode.TransportCallInProgress ||
    code === HardwareErrorCode.BleConnectedError ||
    code === HardwareErrorCode.BleDeviceNotBonded ||
    code === HardwareErrorCode.BleDeviceBondError ||
    code === HardwareErrorCode.BleDeviceBondedCanceled ||
    code === HardwareErrorCode.BlePeerRemovedPairingInformation ||
    code === HardwareErrorCode.BleBondInvalid ||
    code === HardwareErrorCode.BleDeviceDisconnected ||
    code === HardwareErrorCode.BleCharacteristicNotFound ||
    code === HardwareErrorCode.BleCharacteristicNotifyError ||
    code === HardwareErrorCode.BleCharacteristicNotifyChangeFailure ||
    code === HardwareErrorCode.BleServiceNotFound ||
    code === HardwareErrorCode.BlePoweredOff ||
    code === HardwareErrorCode.BleUnsupported ||
    code === HardwareErrorCode.BleLocationError
  );
};

const isUnstartedElectronWakeError = (error: unknown): boolean => {
  const candidate = error as { errorCode?: unknown; params?: { writeRejected?: unknown } };
  const code = candidate?.errorCode;
  // Errors returned before a GATT write is submitted or explicitly rejected by the host
  // (e.g. Windows pairing rejection with status: 3) leave the peripheral untouched.
  return (
    candidate?.params?.writeRejected === true ||
    code === HardwareErrorCode.BleCharacteristicNotFound ||
    code === HardwareErrorCode.BlePoweredOff ||
    code === HardwareErrorCode.BleUnsupported ||
    code === HardwareErrorCode.BleLocationError
  );
};

/**
 * Desktop Electron BLE transport with automatic Protocol V1/V2 detection.
 *
 * Protocol V1 devices continue using chunked packets. Protocol V2 is detected
 * after a Protocol V1 GetFeatures timeout by probing Protocol V2 Ping.
 */
export default class ElectronBleTransport {
  private _messages: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  private _messagesV2: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  private protocolV2SchemaConfiguration: string | undefined;

  name = 'ElectronBleTransport';

  configured = false;

  runPromise: Deferred<Uint8Array | string> | null = null;

  private runPromiseDeviceId: string | null = null;

  Log?: any;

  emitter?: EventEmitter;

  private connectedDevices: Set<string> = new Set();

  private retainedDevices: Set<string> = new Set();

  private protocolV2CallCounts: Map<string, number> = new Map();

  /**
   * Devices whose acquire() is still in flight.
   *
   * A native connect that never calls back has not reached `connectedDevices`
   * yet, so this is the only record that the renderer is still trying to own
   * the link; `releaseNative()` needs it to cancel that pending connect.
   */
  private acquiringDevices: Set<string> = new Set();

  private stopped = false;

  private stopPromise?: Promise<void>;

  private deviceProtocol: Map<string, ProtocolType> = new Map();

  private deviceProtocolHints: Map<string, ProtocolType> = new Map();

  private silentDetections = new Map<string, 'silent' | 'woken'>();

  private probeResponseTimeoutErrors = new WeakSet<Error>();

  private lastV1ProbeFailedWithoutTimeout: Set<string> = new Set();

  private acquireGenerations: Map<string, number> = new Map();

  private nextAcquireGeneration = 1;

  private deviceMtus: Map<string, number> = new Map();

  private devicePacketCapacities: Map<string, number> = new Map();

  private v1Buffers: Map<string, { buffer: number[]; bufferLength: number }> = new Map();

  private v2Assemblers: Map<string, ProtocolV2FrameAssembler> = new Map();

  private v2FrameQueues: Map<string, Uint8Array[]> = new Map();

  private v2FramePromises: Map<string, Deferred<Uint8Array>> = new Map();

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
    onLinkInvalidated: async (uuid, reason) => {
      this.v2Assemblers.get(uuid)?.reset();
      this.rejectProtocolV2Frames(uuid, new Error(reason));
      this.Log?.debug('[Electron BLE] Protocol V2 link invalidated:', uuid, reason);
      if (!this.stopped && reason.startsWith('Protocol V2 link-fatal error:')) {
        await this.releaseNative(uuid, { forceNative: true });
      }
    },
  });

  /** One-shot guard so a missing preload `release` bridge is reported once. */
  private warnedMissingRelease = false;

  private notificationCleanups: Map<string, () => void> = new Map();

  private mtuCleanups: Map<string, () => void> = new Map();

  /**
   * Transport-lifetime subscription to host BLE disconnects.
   *
   * This must NOT be scoped to acquire()/release(): a logical release keeps the
   * native link alive for the keep-alive window, so a device that drops while
   * idle would otherwise go unobserved and consumers would never learn it left
   * (OK-60486).
   */
  private hostDisconnectCleanup?: () => void;

  private notificationTokens: Map<string, number> = new Map();

  private nextNotificationToken = 1;

  private normalizeBluetoothError(error: any): any {
    if (error && typeof error === 'object') {
      if (typeof error.errorCode === 'number') {
        return ERRORS.TypedError(
          error.errorCode,
          typeof error.message === 'string' ? error.message : undefined,
          error.params
        );
      }
      if ('code' in error) {
        if (error.code === HardwareErrorCode.BlePoweredOff) {
          return ERRORS.TypedError(HardwareErrorCode.BlePoweredOff);
        }
        if (error.code === HardwareErrorCode.BleUnsupported) {
          return ERRORS.TypedError(HardwareErrorCode.BleUnsupported);
        }
        if (error.code === HardwareErrorCode.BlePermissionError) {
          return ERRORS.TypedError(HardwareErrorCode.BlePermissionError);
        }
        if (error.code === HardwareErrorCode.BleLocationError) {
          return ERRORS.TypedError(HardwareErrorCode.BleLocationError);
        }
      }
      const errorMessage = error.message || String(error);
      const poweredOffMessage = HardwareErrorCodeMessage[HardwareErrorCode.BlePoweredOff];
      const unsupportedMessage = HardwareErrorCodeMessage[HardwareErrorCode.BleUnsupported];
      const permissionMessage = HardwareErrorCodeMessage[HardwareErrorCode.BleLocationError];

      if (errorMessage.includes(poweredOffMessage) || errorMessage.includes('poweredOff')) {
        return ERRORS.TypedError(HardwareErrorCode.BlePoweredOff);
      }
      if (errorMessage.includes(unsupportedMessage) || errorMessage.includes('unsupported')) {
        return ERRORS.TypedError(HardwareErrorCode.BleUnsupported);
      }
      if (errorMessage.includes(permissionMessage) || errorMessage.includes('unauthorized')) {
        return ERRORS.TypedError(HardwareErrorCode.BleLocationError);
      }
    }
    return error;
  }

  private handleBluetoothError(error: any): never {
    throw this.normalizeBluetoothError(error);
  }

  private cleanupDeviceState(deviceId: string): void {
    this.protocolV2Links
      .invalidateLink(deviceId, 'Electron BLE device state cleaned')
      .catch(error => this.Log?.debug('[Electron BLE] link cleanup failed:', error));
    this.connectedDevices.delete(deviceId);
    this.retainedDevices.delete(deviceId);
    this.deviceProtocol.delete(deviceId);
    this.deviceMtus.delete(deviceId);
    this.devicePacketCapacities.delete(deviceId);
    // Keep deviceProtocolHints — it's inferred from device name (e.g. "Pro 2" → V2)
    // and doesn't depend on connection state. Preserving it avoids redundant V1 probe on reconnect.
    this.v1Buffers.delete(deviceId);
    this.v2Assemblers.delete(deviceId);
    this.lastV1ProbeFailedWithoutTimeout.delete(deviceId);
    this.resetProtocolV2Frames(deviceId);
    this.notificationTokens.delete(deviceId);
    if (this.runPromise && this.runPromiseDeviceId === deviceId) {
      this.runPromise.reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
      this.runPromise = null;
      this.runPromiseDeviceId = null;
    }

    const notifyCleanup = this.notificationCleanups.get(deviceId);
    if (notifyCleanup) {
      notifyCleanup();
      this.notificationCleanups.delete(deviceId);
    }

    const mtuCleanup = this.mtuCleanups.get(deviceId);
    if (mtuCleanup) {
      mtuCleanup();
      this.mtuCleanups.delete(deviceId);
    }
  }

  init(logger: any, emitter?: EventEmitter) {
    this.stopped = false;
    this.stopPromise = undefined;
    this.Log = logger;
    this.emitter = emitter;

    if (!window.desktopApi?.nobleBle) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        'Noble BLE API is not available. Please ensure you are running in Electron with Noble support.'
      );
    }

    this.subscribeHostDisconnects();

    this.Log?.debug('[Electron BLE] Transport initialized');
  }

  private assertRunning() {
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Electron BLE transport is stopped');
    }
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.hostDisconnectCleanup?.();
    this.hostDisconnectCleanup = undefined;

    if (!this.stopPromise) {
      this.stopPromise = this.stopResources();
    }
    return this.stopPromise;
  }

  private async stopResources(): Promise<void> {
    const trackedDeviceIds = new Set<string>([
      ...this.connectedDevices,
      ...this.retainedDevices,
      ...this.acquiringDevices,
      ...this.notificationCleanups.keys(),
      ...this.mtuCleanups.keys(),
      ...this.deviceProtocol.keys(),
      ...this.v1Buffers.keys(),
      ...this.v2Assemblers.keys(),
    ]);

    await Promise.all(Array.from(trackedDeviceIds, deviceId => this.releaseNative(deviceId)));
    this.acquiringDevices.clear();
    this.acquireGenerations.clear();
    this.lastV1ProbeFailedWithoutTimeout.clear();
    this.protocolV2CallCounts.clear();
    this.silentDetections.clear();
    await this.protocolV2Links
      .dispose('Electron BLE transport stopped')
      .catch(error => this.Log?.debug('[Electron BLE] link dispose failed:', error));
  }

  /**
   * One host subscription for the whole transport lifetime. init() can run
   * again after an SDK reset, so drop the previous listener first rather than
   * stacking duplicates.
   */
  private subscribeHostDisconnects() {
    this.hostDisconnectCleanup?.();
    this.hostDisconnectCleanup = window.desktopApi?.nobleBle?.onDeviceDisconnected(
      (disconnectedDevice: { id: string; name: string; reason?: EBleDisconnectReason }) => {
        const uuid = disconnectedDevice?.id;
        if (!uuid) return;

        // The link is gone, so renderer-side state must go with it; the next
        // acquire reconnects from scratch.
        this.cleanupDeviceState(uuid);

        // Every link drop is reported, including the main process reclaiming
        // an idle link on its keep-alive timer: consumers track whether a BLE
        // link is live, not whether the peripheral is theoretically in range,
        // and a link we closed ourselves is still a closed link. Nothing
        // reconnects on its own, so this settles once until the user acts.
        // `reason` is carried for diagnostics only — behaviour is uniform.
        this.Log?.debug(
          '[Electron BLE] Device link dropped:',
          uuid,
          disconnectedDevice.reason ?? EBleDisconnectReason.DeviceDisconnected
        );

        this.emitter?.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, {
          name: disconnectedDevice.name,
          id: uuid,
          connectId: uuid,
        });
      }
    );
  }

  configure(signedData: any) {
    this._messages = parseTransportConfigure(signedData);
    this.configured = true;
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
        .catch(error => this.Log?.debug('[Electron BLE] schema link cleanup failed:', error));
    }
  }

  async listen() {
    return this.enumerate();
  }

  async enumerate(): Promise<OneKeyDeviceInfo[]> {
    try {
      if (!window.desktopApi?.nobleBle) {
        throw new Error('Noble BLE API not available');
      }
      const devices = await invokeNobleBle(window.desktopApi.nobleBle.enumerate());
      this.Log?.debug(`[Electron BLE] enumerate found ${devices.length} device(s):`);
      for (const dev of devices) {
        this.Log?.debug(`[Electron BLE]   id="${dev.id}" name="${dev.name}"`);
        if (dev.id && isPro2FamilyBleName(dev.name)) {
          this.deviceProtocolHints.set(dev.id, 'V2');
        }
      }
      return devices.map(device => toBleDescriptor(device));
    } catch (error) {
      this.Log?.error('[Electron BLE] enumerate failed:', error);
      this.handleBluetoothError(error);
    }
  }

  async acquire(input: BleAcquireInput) {
    const { uuid, forceCleanRunPromise, expectedProtocol, forceProtocolDetection }: AcquireInput =
      input;

    if (!uuid) {
      throw ERRORS.TypedError(HardwareErrorCode.BleRequiredUUID);
    }
    if (input.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }

    const acquireGeneration = this.nextAcquireGeneration;
    this.nextAcquireGeneration += 1;
    this.acquireGenerations.set(uuid, acquireGeneration);
    const isCurrentAcquire = () => this.acquireGenerations.get(uuid) === acquireGeneration;
    const assertAcquireActive = () => {
      this.assertRunning();
      if (input.abortSignal?.aborted || !isCurrentAcquire()) {
        throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
      }
    };

    const retainedToken =
      this.retainedDevices.has(uuid) &&
      !forceProtocolDetection &&
      (!expectedProtocol || expectedProtocol === 'V2') &&
      this.deviceProtocol.get(uuid) === 'V2'
        ? this.notificationTokens.get(uuid)
        : undefined;
    this.retainedDevices.delete(uuid);
    if (this.connectedDevices.has(uuid) && retainedToken === undefined) {
      await this.release(uuid);
    }

    assertAcquireActive();

    if (forceCleanRunPromise && this.runPromise) {
      const error = ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise);
      this.runPromise.reject(error);
      this.runPromise = null;
      this.runPromiseDeviceId = null;
    }

    this.acquiringDevices.add(uuid);
    let connectAttempted = false;
    try {
      if (!window.desktopApi?.nobleBle) {
        throw new Error('Noble BLE API not available');
      }

      const device = await invokeNobleBle(window.desktopApi.nobleBle.getDevice(uuid));
      assertAcquireActive();
      if (!device) {
        throw ERRORS.TypedError(HardwareErrorCode.DeviceNotFound, `Device ${uuid} not found`);
      }
      // A disconnect during the IPC lookup invalidates the retained notification generation.
      const isRetainedLinkCurrent = () =>
        retainedToken !== undefined &&
        this.notificationTokens.get(uuid) === retainedToken &&
        this.connectedDevices.has(uuid) &&
        this.deviceProtocol.get(uuid) === 'V2';
      if (isRetainedLinkCurrent()) {
        // Renew the kept-alive link in the main process before reusing it: CONNECT
        // cancels a pending idle disconnect, waits for one already tearing the link
        // down, and arms the busy backstop. A teardown it waited on broadcasts the
        // disconnect first, which invalidates the retained generation checked below.
        connectAttempted = true;
        try {
          await invokeNobleBle(window.desktopApi.nobleBle.connect(uuid));
        } catch (error) {
          this.handleBluetoothError(error);
        }
        assertAcquireActive();
        if (isRetainedLinkCurrent()) {
          return {
            ...toBleDescriptor({ id: device.id, name: device.name }, 'V2'),
            uuid,
          };
        }
      }
      const protocolHint = expectedProtocol
        ? undefined
        : input.protocolHint ?? this.deviceProtocolHints.get(uuid);
      if (protocolHint) {
        this.deviceProtocolHints.set(uuid, protocolHint);
      }

      try {
        connectAttempted = true;
        await invokeNobleBle(window.desktopApi.nobleBle.connect(uuid));
        assertAcquireActive();
        this.connectedDevices.add(uuid);
      } catch (error) {
        this.handleBluetoothError(error);
      }
      assertAcquireActive();

      const mtuCleanup = this.createMtuSubscription(uuid);
      if (mtuCleanup) {
        this.mtuCleanups.set(uuid, mtuCleanup);
      }

      this.v1Buffers.set(uuid, { buffer: [], bufferLength: 0 });
      this.v2Assemblers.set(uuid, new ProtocolV2FrameAssembler(PROTOCOL_V2_BLE_FRAME_MAX_BYTES));

      try {
        await invokeNobleBle(window.desktopApi.nobleBle.subscribe(uuid));
      } catch (error) {
        this.handleBluetoothError(error);
      }
      assertAcquireActive();
      const connectedDevice = await this.refreshBlePacketCapacity(uuid);
      assertAcquireActive();
      const resolvedDeviceName = connectedDevice?.name || device.name;
      const effectiveProtocolHint = expectedProtocol
        ? undefined
        : protocolHint ?? (isPro2FamilyBleName(resolvedDeviceName) ? 'V2' : undefined);
      if (effectiveProtocolHint) {
        this.deviceProtocolHints.set(uuid, effectiveProtocolHint);
      }

      const cleanup = this.createNotificationSubscription(uuid);
      this.notificationCleanups.set(uuid, cleanup);

      const protocolType = await this.detectProtocol(
        uuid,
        expectedProtocol,
        effectiveProtocolHint,
        {
          isKnownLegacyV1Device: isLegacyProtocolV1BleName(resolvedDeviceName),
          onlyConnectBleDevice: input.onlyConnectBleDevice,
          abortSignal: input.abortSignal,
        }
      );
      assertAcquireActive();
      if (protocolType === 'V2') {
        this.Log?.debug('[Electron BLE] Protocol V2 write configured', {
          writeMode: 'withoutResponse',
          negotiatedMtu: this.deviceMtus.get(uuid),
          packetCapacity: this.devicePacketCapacities.get(uuid) ?? BLE_PACKET_SIZE_FALLBACK,
        });
      }

      return {
        ...toBleDescriptor({ id: device.id, name: resolvedDeviceName }, protocolType),
        uuid,
      };
    } catch (error) {
      this.Log?.error('[Electron BLE] acquire failed:', error);
      if (isCurrentAcquire()) {
        try {
          const nobleBle = window.desktopApi?.nobleBle;
          if (nobleBle && !this.stopped && (connectAttempted || this.connectedDevices.has(uuid))) {
            if (this.connectedDevices.has(uuid)) {
              await invokeNobleBle(nobleBle.unsubscribe(uuid)).catch(cleanupError => {
                this.Log?.debug('[Electron BLE] acquire unsubscribe failed:', cleanupError);
              });
            }
            await invokeNobleBle(nobleBle.disconnect(uuid));
          }
        } catch (cleanupError) {
          this.Log?.debug('[Electron BLE] acquire cleanup failed:', cleanupError);
        }
        this.cleanupDeviceState(uuid);
      }
      throw this.normalizeBluetoothError(error);
    } finally {
      if (isCurrentAcquire()) {
        this.acquiringDevices.delete(uuid);
      }
    }
  }

  async release(
    id: string,
    onclose?: boolean,
    keepSession?: boolean,
    options?: TransportReleaseOptions
  ) {
    try {
      const retainLink =
        (keepSession === true || options?.retainLink === true) &&
        !onclose &&
        this.connectedDevices.has(id) &&
        this.deviceProtocol.get(id) === 'V2' &&
        !this.protocolV2CallCounts.has(id);
      if (!retainLink) {
        await this.protocolV2Links.invalidateLink(id, 'Electron BLE transport released');
      }
      await this.releaseLogical(id, keepSession, retainLink);
    } catch (error) {
      this.Log?.error('[Electron BLE] release failed:', error);
      this.cleanupDeviceState(id);
    }
  }

  // DeviceConnector.disconnect feature-detects this; without it REQUIRE_DISCONNECT
  // recovery is a no-op and keep-alive hands the wedged link to every retry.
  async disconnect(id: string) {
    return this.releaseNative(id);
  }

  // Hard teardown, error paths only: a link presumed dead must not be reused.
  //
  // The native disconnect is sent while the renderer still owns the link, or is
  // still trying to get it: a stuck acquire has not reached `connectedDevices`
  // yet, and its pending native connect can only be cancelled from here, so the
  // Core acquire deadline would otherwise be unable to terminate it.
  //
  // It is NOT sent for a device the renderer has already released logically.
  // That link belongs to the main-process keep-alive timer, and dropping it on
  // the routine post-call `cancel()` (Device.interruptionFromUser, no acquire
  // held, empty request queue) costs a full cold reconnect on the very next
  // operation — measured 2.93s on Pro and 17-26s on Pro 2.
  private async releaseNative(id: string, options?: { forceNative?: boolean }) {
    const rendererOwnsLink = this.connectedDevices.has(id) || this.acquiringDevices.has(id);
    const shouldDisconnect = options?.forceNative === true || rendererOwnsLink;
    try {
      const nobleBle = window.desktopApi?.nobleBle;
      if (nobleBle && shouldDisconnect) {
        if (this.connectedDevices.has(id)) {
          await invokeNobleBle(nobleBle.unsubscribe(id)).catch(error => {
            this.Log?.debug('[Electron BLE] release unsubscribe failed:', error);
          });
        }
        await invokeNobleBle(nobleBle.disconnect(id));
      }
      this.cleanupDeviceState(id);
    } catch (error) {
      this.Log?.error('[Electron BLE] release failed:', error);
      this.cleanupDeviceState(id);
    }
  }

  // Retained V2 links reuse their renderer listeners; legacy releases remove them.
  private async releaseLogical(id: string, keepSession?: boolean, retainLink = false) {
    try {
      if (!this.connectedDevices.has(id)) return;
      if (retainLink) {
        this.retainedDevices.add(id);
      } else {
        this.cleanupDeviceState(id);
      }

      const release = window.desktopApi?.nobleBle?.release;
      if (!release) {
        // Degraded, not broken: say it once, it just looks like a slow device.
        if (!this.warnedMissingRelease) {
          this.warnedMissingRelease = true;
          this.Log?.error(
            '[Electron BLE] desktopApi.nobleBle.release is missing from the preload bridge; ' +
              'keep-alive idle countdown will never start — map NOBLE_BLE_RELEASE in the desktop preload'
          );
        }
        return;
      }
      await invokeNobleBle(release(id, keepSession));
    } catch (error) {
      this.Log?.error('[Electron BLE] logical release failed:', error);
      this.cleanupDeviceState(id);
    }
  }

  private createProtocolMismatchError(expected: ProtocolType) {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed, undefined, {
      expectedProtocol: expected,
    });
  }

  private createProtocolDetectionError() {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed);
  }

  private clearProbeProtocol(uuid: string, protocol: ProtocolType) {
    if (this.deviceProtocol.get(uuid) === protocol) {
      this.deviceProtocol.delete(uuid);
    }
  }

  private async detectProtocol(
    uuid: string,
    expectedProtocol?: ProtocolType,
    protocolHint?: ProtocolType,
    options: {
      isKnownLegacyV1Device?: boolean;
      onlyConnectBleDevice?: boolean;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<ProtocolType> {
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }

    // A declared V1 is taken at face value, as the React Native transport
    // already does on iOS: the caller reads the protocol off its own device
    // record, so probing re-asks a question that is already answered and adds a
    // round trip to every cold connect. It also fails in a way that costs the
    // session: a device whose protocol session has stalled ignores the probe
    // frame, and the timeout became a protocol-mismatch error that stopped Core
    // from ever sending Initialize — the one frame such a device still answers,
    // and how it gets revived. A declared V2 keeps probing, matching iOS, so a
    // USB-priority "link disabled" surfaces here rather than as an unmapped
    // error later. An undeclared protocol still goes through full detection.
    if (expectedProtocol === 'V1') {
      this.deviceProtocol.set(uuid, 'V1');
      this.Log?.debug(`[Electron BLE] detectProtocol: uuid=${uuid} -> V1 (expected, no probe)`);
      return 'V1';
    }

    if (expectedProtocol === 'V2') {
      if (await this.probeProtocolV2(uuid, expectedProtocol)) {
        this.deviceProtocol.set(uuid, 'V2');
        this.Log?.debug(`[Electron BLE] detectProtocol: uuid=${uuid} -> V2 (expected)`);
        return 'V2';
      }
      throw this.createProtocolMismatchError(expectedProtocol);
    }

    // Protocol must be actively probed after connection. Name, PID, and descriptors only
    // influence probe order; a V2 hint probes V2 first and falls back to V1.
    const probeOrder: ProtocolType[] =
      protocolHint === 'V2' || this.deviceProtocol.get(uuid) === 'V2' ? ['V2', 'V1'] : ['V1', 'V2'];

    for (let i = 0; i < probeOrder.length; i += 1) {
      this.assertRunning();
      const protocol = probeOrder[i];
      const isLastProbe = i === probeOrder.length - 1;
      if (i > 0) {
        // Keep the physical BLE link while switching probes. Reconnecting here can
        // summon a second OS pairing prompt for a device that is still onboarding.
        await this.resetProbeStateAfterProtocolProbe(uuid, probeOrder[i - 1]);
        this.assertRunning();
      }
      this.lastV1ProbeFailedWithoutTimeout.delete(uuid);
      let detected =
        protocol === 'V1'
          ? await this.probeProtocolV1(uuid, isLastProbe)
          : await this.probeProtocolV2(uuid, undefined, isLastProbe);
      if (!detected && protocol === 'V1' && !this.lastV1ProbeFailedWithoutTimeout.has(uuid)) {
        detected = await this.wakeSilentProtocolV1Device(uuid, probeOrder, options);
      }
      this.assertRunning();
      if (detected) {
        this.deviceProtocol.set(uuid, protocol);
        this.silentDetections.delete(uuid);
        this.Log?.debug(`[Electron BLE] detectProtocol: uuid=${uuid} -> ${protocol}`);
        return protocol;
      }
    }

    if (!this.silentDetections.has(uuid)) {
      this.silentDetections.set(uuid, 'silent');
    }
    this.deviceProtocol.delete(uuid);
    throw this.createProtocolDetectionError();
  }

  private async wakeSilentProtocolV1Device(
    uuid: string,
    probeOrder: ProtocolType[],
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
    this.assertRunning();

    // A timed-out GetFeatures probe retires the renderer notification listener;
    // re-attach it on the live physical link before sending Initialize.
    await this.resetProbeStateAfterProtocolProbe(uuid, 'V1');
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    this.assertRunning();

    const previousSilentState = this.silentDetections.get(uuid);
    this.silentDetections.set(uuid, 'woken');
    this.Log?.debug('[Electron BLE] sending Protocol V1 Initialize wake', {
      connectIdSuffix: uuid.slice(-8),
      source: options.isKnownLegacyV1Device ? 'legacy-v1-name' : 'silent-retry',
    });

    let answeredV1 = false;
    try {
      this.deviceProtocol.set(uuid, 'V1');
      const response = await this.callProtocolV1(
        uuid,
        'Initialize',
        {},
        { timeoutMs: PROTOCOL_PROBE_TIMEOUT_MS },
        { oneShot: true },
        true
      );
      answeredV1 = typeof response?.type === 'string';
    } catch (error) {
      this.clearProbeProtocol(uuid, 'V1');
      if (isUnstartedElectronWakeError(error)) {
        if (previousSilentState) {
          this.silentDetections.set(uuid, previousSilentState);
        } else {
          this.silentDetections.delete(uuid);
        }
      }
      this.Log?.debug('[Electron BLE] Protocol V1 Initialize wake failed:', error);
      if (shouldRethrowElectronProtocolProbeError(error)) {
        throw error;
      }
    }

    if (answeredV1) {
      return true;
    }
    if (options.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    this.assertRunning();
    await this.resetProbeStateAfterProtocolProbe(uuid, 'V1');
    this.assertRunning();
    return this.probeProtocolV1(uuid);
  }

  private createNotificationSubscription(uuid: string) {
    if (!window.desktopApi?.nobleBle) {
      throw new Error('Noble BLE API not available');
    }

    const notificationToken = this.nextNotificationToken;
    this.nextNotificationToken += 1;
    this.notificationTokens.set(uuid, notificationToken);

    return window.desktopApi.nobleBle.onNotification((deviceId: string, data: string) => {
      if (deviceId === uuid && this.notificationTokens.get(uuid) === notificationToken) {
        this.handleNotification(uuid, data);
      }
    });
  }

  private async resetProbeStateAfterProtocolProbe(uuid: string, protocol: ProtocolType) {
    await this.protocolV2Links.invalidateLink(
      uuid,
      `Reset notify state after Protocol ${protocol} probe`
    );
    this.v1Buffers.set(uuid, { buffer: [], bufferLength: 0 });
    this.v2Assemblers.get(uuid)?.reset();
    this.resetProtocolV2Frames(uuid);
    if (this.runPromise && this.runPromiseDeviceId === uuid) {
      const error = ERRORS.TypedError(HardwareErrorCode.BleForceCleanRunPromise);
      this.runPromise.reject(error);
      this.runPromise = null;
      this.runPromiseDeviceId = null;
    }

    // A timed-out V1 probe retires its renderer notification token so a late V1
    // response cannot satisfy the V2 probe. Install a fresh listener without
    // touching the native GATT subscription or physical connection.
    if (!this.notificationCleanups.has(uuid)) {
      const cleanup = this.createNotificationSubscription(uuid);
      this.notificationCleanups.set(uuid, cleanup);
    }
  }

  private async probeProtocolV1(uuid: string, isLastProbe = false) {
    if (!this._messages) {
      return false;
    }

    try {
      this.deviceProtocol.set(uuid, 'V1');
      // GetFeatures identifies Protocol V1 without resetting an existing wallet
      // session before Core has a chance to restore a hidden wallet. Use a one-shot
      // native write so a fresh Windows link does not stall 28s in the 15-attempt
      // pairing retry loop when a sleeping Classic silently ignores GetFeatures.
      this.lastV1ProbeFailedWithoutTimeout.delete(uuid);
      await this.callProtocolV1(
        uuid,
        'GetFeatures',
        {},
        { timeoutMs: PROTOCOL_PROBE_TIMEOUT_MS },
        { oneShot: true },
        true
      );
      return true;
    } catch (error) {
      this.clearProbeProtocol(uuid, 'V1');
      this.Log?.debug('[Electron BLE] Protocol V1 GetFeatures probe failed:', error);
      if (shouldRethrowElectronProtocolProbeError(error, isLastProbe)) {
        throw error;
      }
      if (!(error instanceof Error && this.probeResponseTimeoutErrors.has(error))) {
        this.lastV1ProbeFailedWithoutTimeout.add(uuid);
      }
      return false;
    }
  }

  private async probeProtocolV2(
    uuid: string,
    expectedProtocol?: ProtocolType,
    isLastProbe = false
  ) {
    if (!this._messages || !this._messagesV2) {
      return false;
    }

    this.deviceProtocol.set(uuid, 'V2');
    this.v2Assemblers.get(uuid)?.reset();
    try {
      const detected = await probeProtocolV2Helper({
        call: (name, data, options) => this.callProtocolV2(uuid, name, data, options),
        timeoutMs: PROTOCOL_V2_PROBE_TIMEOUT_MS,
        logger: this.Log,
        logPrefix: 'ProtocolV2 BLE',
        onProbeFailed: () => {
          this.v2Assemblers.get(uuid)?.reset();
          this.resetProtocolV2Frames(uuid);
        },
        // A declared V2 protocol needs no fallback; preserve the actual link failure.
        shouldRethrow: error =>
          expectedProtocol === 'V2' || shouldRethrowElectronProtocolProbeError(error, isLastProbe),
      });
      if (!detected) {
        this.clearProbeProtocol(uuid, 'V2');
      }
      return detected;
    } catch (error) {
      this.clearProbeProtocol(uuid, 'V2');
      throw error;
    }
  }

  private async writeOnce(uuid: string, hexData: string): Promise<void> {
    this.assertRunning();
    const nobleBle = window.desktopApi?.nobleBle;
    if (!nobleBle) {
      throw new Error('Noble BLE API not available');
    }

    try {
      await invokeNobleBle(nobleBle.write(uuid, hexData, { pacingDelayMs: 0 }));
      this.assertRunning();
    } catch (error) {
      this.handleBluetoothError(error);
    }
  }

  private async refreshBlePacketCapacity(uuid: string) {
    const nobleBle = window.desktopApi?.nobleBle;
    const device = nobleBle ? await invokeNobleBle(nobleBle.getDevice(uuid)) : undefined;
    this.updateBlePacketCapacity(uuid, device?.mtu);
    return device;
  }

  private updateBlePacketCapacity(uuid: string, mtu?: number): void {
    const packetCapacity = resolveBlePacketCapacity(
      mtu,
      BLE_PACKET_SIZE_MAXIMUM,
      BLE_PACKET_SIZE_FALLBACK
    );
    if (typeof mtu === 'number') {
      this.deviceMtus.set(uuid, mtu);
    } else {
      this.deviceMtus.delete(uuid);
    }
    this.devicePacketCapacities.set(uuid, packetCapacity);
  }

  private createMtuSubscription(uuid: string): (() => void) | undefined {
    const onMtuChanged = window.desktopApi?.nobleBle?.onMtuChanged;
    if (!onMtuChanged) return undefined;
    return onMtuChanged(device => {
      if (device.id === uuid) {
        this.updateBlePacketCapacity(uuid, device.mtu);
      }
    });
  }

  private writeProtocolV2Frame(
    uuid: string,
    frame: Uint8Array,
    context: ProtocolV2CallContext,
    assertCurrentGeneration: () => void
  ) {
    const packetCapacity = this.devicePacketCapacities.get(uuid) ?? BLE_PACKET_SIZE_FALLBACK;
    const shouldPace = !context.highThroughput;
    return writeProtocolV2BleFrame({
      frame,
      packetCapacity,
      assertActive: assertCurrentGeneration,
      signal: context.signal,
      abortMessage: `Protocol V2 BLE write aborted for ${context.messageName}`,
      initialDelayMs: shouldPace && frame.length <= packetCapacity ? BLE_WRITE_DELAY_MS : 0,
      burstSize: shouldPace ? 1 : undefined,
      burstPauseMs: shouldPace ? BLE_WRITE_DELAY_MS : 0,
      writePacket: packet => this.writeOnce(uuid, bytesToHex(packet)),
    });
  }

  private handleNotification(deviceId: string, hexData: string): void {
    if (hexData === 'PAIRING_REJECTED') {
      this.Log?.debug('[Electron BLE] Pairing rejection detected for device:', deviceId);
      const error = ERRORS.TypedError(HardwareErrorCode.BleDeviceBondedCanceled);
      if (this.deviceProtocol.get(deviceId) === 'V2') {
        this.rejectProtocolV2Frames(deviceId, error);
      } else if (this.runPromise && this.runPromiseDeviceId === deviceId) {
        this.runPromise.reject(error);
      }
      return;
    }

    const protocol = this.deviceProtocol.get(deviceId);
    if (!protocol) {
      this.Log?.debug('[Electron BLE] Ignore notification before protocol detection:', deviceId);
      return;
    }
    if (protocol === 'V2') {
      this.handleProtocolV2Notification(deviceId, hexData);
      return;
    }
    const linkDisabledError = this.readProtocolV2LinkDisabledFailure(deviceId, hexData);
    if (linkDisabledError) {
      if (this.runPromise && this.runPromiseDeviceId === deviceId) {
        this.runPromise.reject(linkDisabledError);
      }
      return;
    }
    this.handleProtocolV1Notification(deviceId, hexData);
  }

  private readProtocolV2LinkDisabledFailure(deviceId: string, hexData: string) {
    if (!this._messages || !this._messagesV2) return undefined;

    const assembler = this.v2Assemblers.get(deviceId);
    if (!assembler) return undefined;

    return detectProtocolV2LinkDisabledError({
      schemas: { protocolV1: this._messages, protocolV2: this._messagesV2 },
      assembler,
      bytes: hexToBytes(hexData),
    });
  }

  private handleProtocolV2Notification(deviceId: string, hexData: string): void {
    try {
      const bytes = hexToBytes(hexData);
      if (bytes.length === 0) return;

      const assembler = this.v2Assemblers.get(deviceId);
      if (!assembler) return;

      for (const frameData of assembler.drain(bytes)) {
        this.resolveProtocolV2Frame(deviceId, frameData);
      }
    } catch (error) {
      this.Log?.error('[Electron BLE] Protocol V2 notification error:', error);
      const notifyError = ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError);
      this.rejectProtocolV2Frames(deviceId, notifyError);
    }
  }

  private getProtocolV2FrameQueue(uuid: string) {
    let queue = this.v2FrameQueues.get(uuid);
    if (!queue) {
      queue = [];
      this.v2FrameQueues.set(uuid, queue);
    }
    return queue;
  }

  private resolveProtocolV2Frame(uuid: string, frame: Uint8Array) {
    const framePromise = this.v2FramePromises.get(uuid);
    if (framePromise) {
      framePromise.resolve(frame);
      this.v2FramePromises.delete(uuid);
      return;
    }
    this.getProtocolV2FrameQueue(uuid).push(frame);
  }

  private resetProtocolV2Frames(uuid: string) {
    this.rejectProtocolV2Frames(uuid, new Error(`Protocol V2 frame state reset for ${uuid}`));
  }

  private rejectProtocolV2Frames(uuid: string, error: Error) {
    this.v2FrameQueues.delete(uuid);
    const framePromise = this.v2FramePromises.get(uuid);
    if (framePromise) {
      this.v2FramePromises.delete(uuid);
      framePromise.reject(error);
    }
  }

  private async readProtocolV2Frame(uuid: string) {
    const queuedFrame = this.getProtocolV2FrameQueue(uuid).shift();
    if (queuedFrame) {
      return queuedFrame;
    }

    const framePromise = createDeferred<Uint8Array>();
    this.v2FramePromises.set(uuid, framePromise);
    try {
      return await framePromise.promise;
    } finally {
      if (this.v2FramePromises.get(uuid) === framePromise) {
        this.v2FramePromises.delete(uuid);
      }
    }
  }

  private handleProtocolV1Notification(deviceId: string, hexData: string): void {
    const result = this.processProtocolV1Notification(deviceId, hexData);

    if (result.error) {
      this.Log?.error('[Electron BLE] Protocol V1 packet processing error:', result.error);
      if (this.runPromise && this.runPromiseDeviceId === deviceId) {
        this.runPromise.reject(ERRORS.TypedError(HardwareErrorCode.BleWriteCharacteristicError));
      }
      return;
    }

    if (
      result.isComplete &&
      result.completePacket &&
      this.runPromise &&
      this.runPromiseDeviceId === deviceId
    ) {
      this.runPromise.resolve(result.completePacket);
    }
  }

  async call(
    uuid: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    if (!this._messages) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    if (!this.connectedDevices.has(uuid)) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotFound, `Device ${uuid} not connected`);
    }

    const protocol = this.deviceProtocol.get(uuid);
    if (!protocol) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `Device protocol has not been detected for ${uuid}`
      );
    }
    if (protocol === 'V2') {
      return this.callProtocolV2(uuid, name, data, options);
    }
    return this.callProtocolV1(uuid, name, data, options);
  }

  async post(uuid: string, name: string, data: Record<string, unknown>) {
    if (this.deviceProtocol.get(uuid) === 'V2') {
      await this.protocolV2Links.sendFlowControl(
        uuid,
        () => this.createProtocolV2Adapter(uuid),
        name,
        data
      );
      return;
    }
    await this.callProtocolV1(uuid, name, data);
  }

  private async callProtocolV1(
    uuid: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions,
    writeOptions?: NobleBleWriteOptions,
    isProtocolProbe = false
  ) {
    if (!this._messages) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    const forceRun = name === 'Initialize' || name === 'Cancel';
    if (this.runPromise && !forceRun) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportCallInProgress);
    }

    const runPromise = createDeferred<Uint8Array | string>();
    runPromise.promise.catch(() => undefined);
    this.runPromise = runPromise;
    this.runPromiseDeviceId = uuid;
    const messages = this._messages;
    const buffers = ProtocolV1.encodeTransportPackets(messages, name, data);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let responseTimedOut = false;

    try {
      if (!window.desktopApi?.nobleBle) {
        throw new Error('Noble BLE write API not available');
      }

      for (let i = 0; i < buffers.length; i++) {
        const buffer = buffers[i];
        if (!buffer || typeof buffer.toString !== 'function') {
          throw new Error(`Buffer ${i + 1} is invalid`);
        }
        const hexString = buffer.toString('hex');
        if (hexString.length === 0) {
          throw new Error(`Buffer ${i + 1} is empty`);
        }
        await invokeNobleBle(
          writeOptions
            ? window.desktopApi.nobleBle.write(uuid, hexString, writeOptions)
            : window.desktopApi.nobleBle.write(uuid, hexString)
        );
      }

      const response = await Promise.race([
        runPromise.promise,
        new Promise<never>((_, reject) => {
          if (options?.timeoutMs) {
            timeout = setTimeout(() => {
              responseTimedOut = true;
              const error = ERRORS.TypedError(
                HardwareErrorCode.BleTimeoutError,
                `BLE response timeout after ${options.timeoutMs}ms for ${name}`
              );
              runPromise.reject(error);
              reject(error);
            }, options.timeoutMs);
          }
        }),
      ]);
      if (typeof response !== 'string') {
        throw new Error('Returning data is not string.');
      }

      const jsonData = ProtocolV1.decodeMessage(messages, response);
      return check.call(jsonData);
    } catch (e) {
      this.Log?.error('[Electron BLE] Protocol V1 call error:', e);
      if ((e as { errorCode?: unknown })?.errorCode === HardwareErrorCode.BleTimeoutError) {
        this.v1Buffers.set(uuid, { buffer: [], bufferLength: 0 });
        const notifyCleanup = this.notificationCleanups.get(uuid);
        notifyCleanup?.();
        this.notificationCleanups.delete(uuid);
        this.notificationTokens.delete(uuid);
        if (!isProtocolProbe) {
          await this.releaseNative(uuid, { forceNative: true });
        }
      }
      const normalized = this.normalizeBluetoothError(e);
      if (isProtocolProbe && responseTimedOut && normalized instanceof Error) {
        this.probeResponseTimeoutErrors.add(normalized);
      }
      throw normalized;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (this.runPromise === runPromise) {
        this.runPromise = null;
        this.runPromiseDeviceId = null;
      }
    }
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

    const callOptions = options;

    this.protocolV2CallCounts.set(uuid, (this.protocolV2CallCounts.get(uuid) ?? 0) + 1);
    try {
      return await this.protocolV2Links.call(
        uuid,
        () => this.createProtocolV2Adapter(uuid),
        name,
        data,
        callOptions
      );
    } catch (e) {
      this.Log?.error('[Electron BLE] Protocol V2 call error:', e);
      throw e;
    } finally {
      const remaining = (this.protocolV2CallCounts.get(uuid) ?? 1) - 1;
      if (remaining > 0) this.protocolV2CallCounts.set(uuid, remaining);
      else this.protocolV2CallCounts.delete(uuid);
    }
  }

  private createProtocolV2Adapter(uuid: string) {
    const generation = this.notificationTokens.get(uuid) ?? 0;
    const assertCurrentGeneration = () => {
      if (this.notificationTokens.get(uuid) !== generation) {
        throw new Error(`Protocol V2 notification generation changed for ${uuid}`);
      }
    };

    return {
      router: PROTOCOL_V2_CHANNEL_BLE_UART,
      maxFrameBytes: PROTOCOL_V2_BLE_FRAME_MAX_BYTES,
      generation,
      prepareCall: () => {
        assertCurrentGeneration();
        this.v2Assemblers.get(uuid)?.reset();
        this.resetProtocolV2Frames(uuid);
      },
      writeFrame: (frame: Uint8Array, context: ProtocolV2CallContext) =>
        this.writeProtocolV2Frame(uuid, frame, context, assertCurrentGeneration),
      readFrame: async () => {
        assertCurrentGeneration();
        const rxFrame = await this.readProtocolV2Frame(uuid);
        if (!(rxFrame instanceof Uint8Array)) {
          throw new Error('Response is not Uint8Array');
        }
        return rxFrame;
      },
      reset: (reason: string) => {
        this.v2Assemblers.get(uuid)?.reset();
        this.rejectProtocolV2Frames(uuid, new Error(reason));
      },
      logger: this.Log,
      logPrefix: 'ProtocolV2 BLE',
      createTimeoutError: (messageName: string, timeout: number) =>
        ERRORS.TypedError(
          HardwareErrorCode.BleTimeoutError,
          `BLE response timeout after ${timeout}ms for ${messageName}`
        ),
    };
  }

  private processProtocolV1Notification(deviceId: string, hexData: string): PacketProcessResult {
    try {
      if (typeof hexData !== 'string') {
        return { isComplete: false, error: 'Invalid hexData type' };
      }

      const data = hexToBytes(hexData);
      if (data.length === 0) {
        return { isComplete: false, error: 'Empty or invalid hex data' };
      }

      const bufferState = this.v1Buffers.get(deviceId);
      if (!bufferState) {
        return { isComplete: false, error: 'No buffer state for device' };
      }

      if (isHeaderChunk(data)) {
        const dataView = new DataView(data.buffer);
        bufferState.bufferLength = dataView.getInt32(5, false);
        bufferState.buffer = [...data.subarray(3)];
      } else {
        if (bufferState.buffer.length === 0) {
          // Tail of a cancelled call, arriving after the buffer was reset. Not an
          // `error`: the caller rejects the in-flight call on that field.
          this.Log?.debug('[Electron BLE] Orphan continuation chunk discarded');
          return { isComplete: false };
        }
        bufferState.buffer = bufferState.buffer.concat([...data]);
      }

      if (bufferState.buffer.length - PROTOCOL_V1_MESSAGE_HEADER_SIZE >= bufferState.bufferLength) {
        const completeBuffer = new Uint8Array(bufferState.buffer);
        bufferState.bufferLength = 0;
        bufferState.buffer = [];

        return { isComplete: true, completePacket: bytesToHex(completeBuffer) };
      }

      return { isComplete: false };
    } catch (error) {
      return { isComplete: false, error: `Packet processing error: ${error}` };
    }
  }

  getProtocolType(path: string): ProtocolType | undefined {
    return this.deviceProtocol.get(path);
  }
}
