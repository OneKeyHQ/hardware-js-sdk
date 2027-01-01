/* eslint-disable no-undef */
import transport, {
  PROTOCOL_V1_CHUNK_PAYLOAD_SIZE,
  PROTOCOL_V1_MESSAGE_HEADER_SIZE,
  PROTOCOL_V1_REPORT_ID,
  PROTOCOL_V1_USB_PACKET_SIZE,
  PROTOCOL_V2_CHANNEL_USB,
  PROTOCOL_V2_FRAME_MAX_BYTES,
  ProtocolV2LinkError,
  ProtocolV2UsbTransportBase,
  TRANSPORT_EVENT,
  probeProtocolV2 as probeProtocolV2Helper,
} from '@onekeyfe/hd-transport';
import {
  ERRORS,
  HardwareError,
  HardwareErrorCode,
  ONEKEY_WEBUSB_FILTER,
  inferProtocolHintFromUsbId,
  isKnownTrezorWebUsbDevice,
  resolveOneKeyUsbDevicePath,
  wait,
} from '@onekeyfe/hd-shared';
import ByteBuffer from 'bytebuffer';

import type EventEmitter from 'events';
import type {
  AcquireInput,
  OneKeyDeviceInfoBase,
  ProtocolType,
  ProtocolV2CallContext,
  ProtocolV2Schemas,
  TransportCallOptions,
} from '@onekeyfe/hd-transport';

const { parseTransportConfigure, check, ProtocolV1 } = transport;

const CONFIGURATION_ID = 1;
const INTERFACE_ID = 0;
const ENDPOINT_ID = 1;
const PACKET_SIZE = PROTOCOL_V1_USB_PACKET_SIZE;
const PAYLOAD_SIZE = PROTOCOL_V1_CHUNK_PAYLOAD_SIZE;
const REPORT_ID = PROTOCOL_V1_REPORT_ID;
const HEADER_LENGTH = PROTOCOL_V1_MESSAGE_HEADER_SIZE;
const PACKET_IO_MAX_RETRIES = 3;
const PACKET_IO_RETRY_DELAY = 300;
const USB_DEVICE_IN_USE = 'USB device is already in use';
const WEBUSB_LIFECYCLE_LOG_PREFIX = '[WebUsbTransport][lifecycle]';
const WEBUSB_ERROR_MESSAGE_LIMIT = 240;
// Legacy devices can take longer to answer Initialize after a WebUSB reset.
// Keep this aligned with Node USB so a slow Protocol V1 response is not
// misreported as a protocol mismatch during acquire.
const PROTOCOL_V1_PROBE_TIMEOUT = 5000;
const PROTOCOL_V2_PROBE_TIMEOUT = 1000;
const EXPECTED_PROTOCOL_V2_PROBE_ATTEMPTS = 2;

/**
 * Device information with path and WebUSB device instance
 */
export interface DeviceInfo extends OneKeyDeviceInfoBase {
  path: string;
  device: USBDevice;
  protocolType?: ProtocolType;
}

/** USB endpoint pair discovered at connect time */
interface DeviceEndpoints {
  interfaceNumber: number;
  endpointIn: number;
  endpointOut: number;
}

interface TransferCancelToken {
  cancelled: boolean;
}

type WebUsbOperation = 'open' | 'claimInterface' | 'transferIn' | 'transferOut';

type WebUsbHandleOperation =
  | 'open'
  | 'reset'
  | 'selectConfiguration'
  | 'claimInterface'
  | 'clearHaltIn'
  | 'clearHaltOut'
  | 'releaseInterface'
  | 'close';

type WebUsbLifecyclePhase = 'start' | 'success' | 'error' | 'skipped';

interface WebUsbConnectOptions {
  expectedProtocol?: ProtocolType;
  forceProtocolDetection?: boolean;
}

/**
 * The navigator.usb disconnect listener is module-scoped and attached at most
 * once: listeners on navigator.usb are global and never garbage collected, so a
 * per-instance listener would retain every transport instance created across
 * SDK re-initializations. Events are routed to the most recently initialized
 * transport instance instead.
 */
let activeWebUsbTransport: WebUsbTransport | undefined;
let usbDisconnectListenerAttached = false;
let nextWebUsbTransportInstanceId = 0;
// Only isolated discovery owns these handles. Normal calls must never close or
// open them, including while native open() is still pending.
const identityProbeHandles = new WeakSet<USBDevice>();
const openingHandles = new WeakSet<USBDevice>();
// A normal acquire keeps ownership even while recovery temporarily closes the handle.
const normalHandleOwners = new WeakMap<USBDevice, WebUsbTransport>();

function registerActiveWebUsbTransport(instance: WebUsbTransport, usb: USB) {
  activeWebUsbTransport = instance;
  if (usbDisconnectListenerAttached) return;
  usbDisconnectListenerAttached = true;
  usb.addEventListener('disconnect', event => {
    if (!event.device) return;
    const path = resolveOneKeyUsbDevicePath(event.device);
    if (!path) return;
    activeWebUsbTransport?.markProtocolStale(path);
    // WebUSB has no device-list poller behind it, so this event is the only
    // signal that the device is gone. Without it consumers never see a
    // DEVICE.DISCONNECT for USB (OK-60486).
    activeWebUsbTransport?.emitDeviceDisconnect(path, event.device);
  });
}

export default class WebUsbTransport extends ProtocolV2UsbTransportBase<string> {
  private readonly transportInstanceId = ++nextWebUsbTransportInstanceId;

  private handleOperationSequence = 0;

  private deviceLogSequence = 0;

  private deviceLogIds = new WeakMap<USBDevice, number>();

  messages: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  /** Protobuf schema for Protocol V2 transports. */
  messagesV2: ReturnType<typeof transport.parseTransportConfigure> | undefined;

  private protocolV2SchemaSource: string | undefined;

  /** Per-path protocol type detected by active wire-level probe. */
  private deviceProtocol: Map<string, ProtocolType> = new Map();

  /** Protocols previously confirmed by an active response for this transport instance. */
  private confirmedDeviceProtocols: Map<string, ProtocolType> = new Map();

  private deviceProtocolHints: Map<string, ProtocolType> = new Map();

  /**
   * Paths whose cached protocol must be re-probed on the next acquire (a USB
   * disconnect was seen, or a transfer-level reconnect happened mid-call).
   */
  private staleProtocolPaths: Set<string> = new Set();

  /** Paths currently acquired (between a successful acquire() and its release()). */
  private acquiredPaths: Set<string> = new Set();

  private identityProbeDevices = new Map<string, USBDevice>();

  private normalDevices = new Map<USBDevice, string>();

  private pendingHandleOperations = new Set<Promise<unknown>>();

  private stopPromise?: Promise<void>;

  private identityProbeCleanupPaths = new Set<string>();

  /**
   * The exact USBDevice object each cached protocol was probed against. The
   * browser returns the same object identity for a device as long as it stays
   * connected, and a replug/reboot always yields a new object — so an identity
   * mismatch proves the device was re-enumerated since the probe, even when the
   * disconnect event itself was delayed or missed.
   */
  private probedDeviceObjects: Map<string, USBDevice> = new Map();

  /**
   * Handles whose last Protocol V2 session ended with every response read and no
   * link failure. Their endpoints hold no stale data, so the next acquire can skip
   * the port reset. Entries are single-use: a failed reconnect resets again.
   */
  private cleanProtocolV2Handles: Map<string, USBDevice> = new Map();

  /**
   * Protocol V2 responses the current session may still have to read, per path.
   * Replaced on every acquire so a late call cannot change a newer session.
   */
  private unreadProtocolV2Responses: Map<string, { count: number }> = new Map();

  /** Per-path USB endpoint / interface numbers (discovered from USB descriptors) */
  private deviceEndpoints: Map<string, DeviceEndpoints> = new Map();

  name = 'WebUsbTransport';

  stopped = false;

  configured = false;

  Log?: any;

  usb?: USB;

  emitter?: EventEmitter;

  /**
   * Cached list of connected devices
   * This is essential for maintaining device references between operations
   */
  deviceList: Array<DeviceInfo> = [];

  configurationId = CONFIGURATION_ID;

  endpointId = ENDPOINT_ID;

  interfaceId = INTERFACE_ID;

  constructor(private readonly identityProbe = false) {
    super({
      router: PROTOCOL_V2_CHANNEL_USB,
      maxFrameBytes: PROTOCOL_V2_FRAME_MAX_BYTES,
      logPrefix: 'ProtocolV2 WebUSB',
    });
  }

  /**
   * Initialize WebUSB transport
   */
  init(logger: any, emitter?: EventEmitter) {
    this.Log = logger;
    this.emitter = emitter;

    const { usb } = navigator;
    if (!usb) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        'WebUSB is not supported by current browsers'
      );
    }
    this.usb = usb;
    if (!this.identityProbe) registerActiveWebUsbTransport(this, usb);
  }

  stop(): Promise<void> {
    const startedAt = Date.now();
    this.stopped = true;
    this.acquiredPaths.clear();
    if (activeWebUsbTransport === this) activeWebUsbTransport = undefined;
    if (!this.stopPromise) {
      this.logLifecycle('stop', { phase: 'start' });
      this.stopPromise = this.stopResources().then(
        () => {
          this.logLifecycle('stop', {
            phase: 'success',
            durationMs: Date.now() - startedAt,
          });
        },
        error => {
          this.logLifecycle('stop', {
            phase: 'error',
            durationMs: Date.now() - startedAt,
            ...this.getDiagnosticError(error),
          });
          // A later discovery can retry closure without dropping the handle guard.
          this.stopPromise = undefined;
          throw error;
        }
      );
    }
    return this.stopPromise;
  }

  private async stopResources() {
    let cleanupError: unknown;
    try {
      await this.disposeProtocolV2UsbLinks('WebUSB transport stopped');
    } catch (error) {
      cleanupError = error;
    }
    // Wait for late open/reset/claim/close completions before releasing ownership.
    // Reads are aborted by closing their handle and reject late results below.
    await Promise.allSettled([...this.pendingHandleOperations]);
    const handles = this.identityProbe
      ? [...this.identityProbeDevices].map(([path, device]) => [device, path] as const)
      : [...this.normalDevices];
    for (const [device, path] of handles) {
      if (!this.identityProbe && normalHandleOwners.get(device) !== this) {
        this.normalDevices.delete(device);
      } else {
        try {
          if (device.opened) {
            const iface = this.deviceEndpoints.get(path)?.interfaceNumber ?? this.interfaceId;
            if (this.getInterfaceClaimed(device, iface) === false) {
              this.logSkippedHandleOperation(
                'releaseInterface',
                device,
                'interface-not-claimed',
                iface
              );
            } else {
              try {
                await this.runLoggedHandleOperation({
                  operation: 'releaseInterface',
                  device,
                  path,
                  interfaceNumber: iface,
                  allowStopped: true,
                  task: () => device.releaseInterface(iface),
                });
              } catch (error) {
                this.Log?.debug('[WebUsbTransport] stop releaseInterface failed:', error);
              }
            }
            await this.runLoggedHandleOperation({
              operation: 'close',
              device,
              path,
              allowStopped: true,
              task: () => device.close(),
            });
            if (device.opened) throw new Error('WebUSB handle remains open after stop');
          }
          if (this.identityProbe) {
            identityProbeHandles.delete(device);
            this.identityProbeDevices.delete(path);
            this.identityProbeCleanupPaths.delete(path);
          } else {
            normalHandleOwners.delete(device);
            this.normalDevices.delete(device);
          }
        } catch (error) {
          cleanupError ??= error;
        }
      }
    }
    this.deviceList = [];
    this.deviceProtocol.clear();
    this.confirmedDeviceProtocols.clear();
    this.deviceProtocolHints.clear();
    this.staleProtocolPaths.clear();
    this.probedDeviceObjects.clear();
    this.cleanProtocolV2Handles.clear();
    this.unreadProtocolV2Responses.clear();
    if (!this.normalDevices.size && !this.identityProbeDevices.size) {
      this.deviceEndpoints.clear();
    }
    if (cleanupError) {
      throw cleanupError instanceof Error
        ? cleanupError
        : new Error(this.getErrorMessage(cleanupError));
    }
  }

  private assertRunning() {
    if (this.stopped) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'WebUSB transport is stopped');
    }
  }

  private async runHandleOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.assertRunning();
    const pending = Promise.resolve(operation());
    this.pendingHandleOperations.add(pending);
    try {
      const result = await pending;
      this.assertRunning();
      return result;
    } finally {
      this.pendingHandleOperations.delete(pending);
    }
  }

  private getInterfaceClaimed(device: USBDevice, interfaceNumber: number) {
    return device.configuration?.interfaces?.find(
      usbInterface => usbInterface.interfaceNumber === interfaceNumber
    )?.claimed;
  }

  private getDeviceLogId(device: USBDevice) {
    const existing = this.deviceLogIds.get(device);
    if (existing) return existing;
    const next = ++this.deviceLogSequence;
    this.deviceLogIds.set(device, next);
    return next;
  }

  private getHandleLogState(device: USBDevice, interfaceNumber?: number) {
    const interfaceClaimed =
      interfaceNumber === undefined ? undefined : this.getInterfaceClaimed(device, interfaceNumber);
    return {
      deviceRefId: this.getDeviceLogId(device),
      opened: device.opened,
      configurationValue: device.configuration?.configurationValue ?? null,
      interfaceNumber: interfaceNumber ?? null,
      interfaceClaimed: interfaceClaimed ?? null,
      identityProbe: this.identityProbe,
      stopped: this.stopped,
      acquiredPathCount: this.acquiredPaths.size,
      normalHandleCount: this.normalDevices.size,
      identityProbeHandleCount: this.identityProbeDevices.size,
      pendingHandleOperationCount: this.pendingHandleOperations.size,
    };
  }

  private getDiagnosticError(error: unknown, path?: string) {
    const errorMessage = this.getErrorMessage(error);
    const redactedMessage = path ? errorMessage.split(path).join('<device>') : errorMessage;
    return {
      errorName: this.getErrorName(error) || 'Error',
      errorMessage: redactedMessage.slice(0, WEBUSB_ERROR_MESSAGE_LIMIT),
      errorCode: error instanceof HardwareError ? error.errorCode : undefined,
    };
  }

  private logLifecycle(event: string, payload: Record<string, unknown> = {}) {
    this.Log?.debug(WEBUSB_LIFECYCLE_LOG_PREFIX, {
      event,
      transportInstanceId: this.transportInstanceId,
      ...payload,
    });
  }

  private logSkippedHandleOperation(
    operation: WebUsbHandleOperation,
    device: USBDevice,
    reason: string,
    interfaceNumber?: number
  ) {
    const operationId = ++this.handleOperationSequence;
    this.logLifecycle('handle-operation', {
      operationId,
      operation,
      phase: 'skipped' satisfies WebUsbLifecyclePhase,
      reason,
      ...this.getHandleLogState(device, interfaceNumber),
    });
  }

  private async runLoggedHandleOperation<T>({
    operation,
    device,
    task,
    path,
    interfaceNumber,
    endpointNumber,
    allowStopped = false,
  }: {
    operation: WebUsbHandleOperation;
    device: USBDevice;
    task: () => Promise<T>;
    path?: string;
    interfaceNumber?: number;
    endpointNumber?: number;
    allowStopped?: boolean;
  }): Promise<T> {
    const operationId = ++this.handleOperationSequence;
    const startedAt = Date.now();
    const details = {
      operationId,
      operation,
      ...(endpointNumber === undefined ? {} : { endpointNumber }),
    };
    this.logLifecycle('handle-operation', {
      ...details,
      phase: 'start' satisfies WebUsbLifecyclePhase,
      ...this.getHandleLogState(device, interfaceNumber),
    });
    try {
      const result = allowStopped ? await task() : await this.runHandleOperation(task);
      this.logLifecycle('handle-operation', {
        ...details,
        phase: 'success' satisfies WebUsbLifecyclePhase,
        durationMs: Date.now() - startedAt,
        ...this.getHandleLogState(device, interfaceNumber),
      });
      return result;
    } catch (error) {
      this.logLifecycle('handle-operation', {
        ...details,
        phase: 'error' satisfies WebUsbLifecyclePhase,
        durationMs: Date.now() - startedAt,
        ...this.getHandleLogState(device, interfaceNumber),
        ...this.getDiagnosticError(error, path),
      });
      throw error;
    }
  }

  /**
   * Announce that a USB device left. Called from the module-scoped disconnect
   * listener, which is why it is public rather than inlined.
   */
  emitDeviceDisconnect(path: string, device?: USBDevice) {
    this.emitter?.emit(TRANSPORT_EVENT.DEVICE_DISCONNECT, {
      name: device?.productName ?? '',
      id: path,
      connectId: path,
    });
  }

  /**
   * Protocol type is a property of the physical device keyed by USB serial number.
   * It can only change across a device reboot (e.g. normal ↔ bootloader mode), and
   * a reboot always surfaces as a USB disconnect. Disconnects (and transfer-level
   * reconnects, which cover a missed disconnect event) only MARK the cached probe
   * result stale instead of deleting it: an in-flight session keeps using the old
   * value so the transfer-level reconnect retries can absorb a transient
   * re-enumeration exactly as they did before the cache existed, while the next
   * acquire re-probes from scratch.
   */
  markProtocolStale(path: string) {
    this.staleProtocolPaths.add(path);
    this.probedDeviceObjects.delete(path);
    this.cleanProtocolV2Handles.delete(path);
  }

  /**
   * Configure Protocol V1 protobuf schema (legacy chunked 0x3F framing).
   */
  configure(signedData: any) {
    const messages = parseTransportConfigure(signedData);
    this.configured = true;
    this.messages = messages;
  }

  /**
   * Cache the Protocol V2 protobuf schema.
   */
  configureProtocolV2(signedData: any) {
    const schemaSource =
      typeof signedData === 'string'
        ? signedData
        : JSON.stringify(signedData) ?? String(signedData);
    if (schemaSource === this.protocolV2SchemaSource) return;

    const hadProtocolV2Schema = this.protocolV2SchemaSource !== undefined;
    this.messagesV2 = parseTransportConfigure(signedData);
    this.protocolV2SchemaSource = schemaSource;
    if (!hadProtocolV2Schema) return;

    this.invalidateAllProtocolV2UsbLinks('Protocol V2 schema reconfigured').catch(error =>
      this.Log?.debug('[WebUsbTransport] schema link cleanup failed:', error)
    );
  }

  /**
   * Request user to select a device
   * This method must be called in response to a user action
   * to comply with WebUSB security requirements
   */
  async promptDeviceAccess() {
    if (!this.usb) return null;
    const startedAt = Date.now();
    this.logLifecycle('prompt-device-access', { phase: 'start' });
    try {
      const device = await this.usb.requestDevice({ filters: ONEKEY_WEBUSB_FILTER });
      this.logLifecycle('prompt-device-access', {
        phase: 'success',
        durationMs: Date.now() - startedAt,
        selected: Boolean(device),
      });
      return device;
    } catch (e) {
      this.logLifecycle('prompt-device-access', {
        phase: 'error',
        durationMs: Date.now() - startedAt,
        ...this.getDiagnosticError(e),
      });
      this.Log.debug(
        'requestDevice error: ',
        e instanceof Error ? `${e.name}: ${e.message}` : String(e)
      );
      return null;
    }
  }

  /**
   * Enumerate already connected devices
   * This method only returns devices that are already authorized by the browser
   * It does NOT prompt the user to select a device
   */
  async enumerate() {
    const startedAt = Date.now();
    this.logLifecycle('enumerate', {
      phase: 'start',
      pendingProbeCleanupCount: this.identityProbeCleanupPaths.size,
    });
    try {
      // Retry only our failed cleanup before Core skips already-open USB handles.
      for (const path of this.identityProbeCleanupPaths) {
        try {
          await this.release(path);
        } catch {
          // Keep ownership while native close still fails; retry on the next probe.
        }
      }
      await this.getConnectedDevices();
      this.logLifecycle('enumerate', {
        phase: 'success',
        durationMs: Date.now() - startedAt,
        deviceCount: this.deviceList.length,
      });
      return this.deviceList;
    } catch (error) {
      this.logLifecycle('enumerate', {
        phase: 'error',
        durationMs: Date.now() - startedAt,
        ...this.getDiagnosticError(error),
      });
      throw error;
    }
  }

  /**
   * Get list of connected devices
   */
  async getConnectedDevices() {
    this.assertRunning();
    if (!this.usb) return [];

    const startedAt = Date.now();
    this.logLifecycle('get-devices', { phase: 'start' });
    let devices: USBDevice[];
    try {
      devices = await this.usb.getDevices();
      this.logLifecycle('get-devices', {
        phase: 'success',
        durationMs: Date.now() - startedAt,
        authorizedDeviceCount: devices.length,
      });
    } catch (error) {
      this.logLifecycle('get-devices', {
        phase: 'error',
        durationMs: Date.now() - startedAt,
        ...this.getDiagnosticError(error),
      });
      throw error;
    }
    this.assertRunning();
    for (const owner of new Set(devices.map(device => normalHandleOwners.get(device)))) {
      if (owner?.stopped) {
        try {
          await owner.stop();
        } catch (error) {
          this.Log?.debug('[WebUsbTransport] stopped owner cleanup failed:', error);
        }
      }
    }
    this.assertRunning();
    const onekeyDevices = devices.filter(dev => {
      const isOneKey = ONEKEY_WEBUSB_FILTER.some(
        (desc: { vendorId: number; productId: number }) =>
          dev.vendorId === desc.vendorId && dev.productId === desc.productId
      );
      return isOneKey && !isKnownTrezorWebUsbDevice(dev);
    });

    this.deviceList = onekeyDevices.flatMap(device => {
      const path = resolveOneKeyUsbDevicePath(device);
      if (!path) return [];
      const protocolHint = inferProtocolHintFromUsbId(device.vendorId, device.productId);
      if (protocolHint) {
        this.deviceProtocolHints.set(path, protocolHint);
      }

      return [
        {
          path,
          device,
          commType: 'webusb',
        },
      ];
    });

    return this.deviceList;
  }

  /**
   * Acquire device control
   */
  async acquire(input: AcquireInput) {
    this.assertRunning();
    if (!input.path) return;
    const startedAt = Date.now();
    this.logLifecycle('acquire', {
      phase: 'start',
      expectedProtocol: input.expectedProtocol ?? null,
      protocolHint: input.protocolHint ?? null,
      forceProtocolDetection: Boolean(input.forceProtocolDetection),
      skipProtocolProbe: Boolean(input.skipProtocolProbe),
      hasCachedProtocol: this.deviceProtocol.has(input.path),
    });
    try {
      if (this.identityProbe) {
        await this.getConnectedDevices();
        this.claimIdentityProbeHandle(input.path, await this.findDevice(input.path));
      } else {
        this.claimNormalHandle(input.path, await this.findDevice(input.path));
      }
      await this.rotateProtocolV2UsbGeneration(input.path, 'WebUSB transport acquired');
      this.unreadProtocolV2Responses.set(input.path, { count: 0 });
      await this.closeOpenDevice(input.path);
      await this.connect(input.path ?? '', true, {
        expectedProtocol: input.expectedProtocol,
        forceProtocolDetection: input.forceProtocolDetection,
      });
      if (input.skipProtocolProbe) {
        if (!input.expectedProtocol) {
          throw ERRORS.TypedError(
            HardwareErrorCode.RuntimeError,
            'skipProtocolProbe requires an expected protocol'
          );
        }
        if (this.confirmedDeviceProtocols.get(input.path) !== input.expectedProtocol) {
          throw ERRORS.TypedError(
            HardwareErrorCode.RuntimeError,
            'skipProtocolProbe requires a previously confirmed protocol for this WebUSB endpoint'
          );
        }
        this.staleProtocolPaths.delete(input.path);
        this.deviceProtocol.set(input.path, input.expectedProtocol);
        const currentDevice = this.deviceList.find(d => d.path === input.path)?.device;
        if (currentDevice) {
          this.probedDeviceObjects.set(input.path, currentDevice);
        }
      } else if (input.forceProtocolDetection) {
        // Explicit recovery/discovery (e.g. detectDeviceConnectProtocol) must
        // probe on the wire regardless of any cached result — the cached
        // binding may be exactly what the caller is trying to recover from.
        this.staleProtocolPaths.delete(input.path);
        this.deviceProtocol.delete(input.path);
        this.deviceProtocolHints.delete(input.path);
      }
      if (!input.skipProtocolProbe && this.staleProtocolPaths.has(input.path)) {
        // The device disconnected (possibly rebooting into another mode) since
        // the protocol was probed — drop the cache so it is re-probed below.
        this.staleProtocolPaths.delete(input.path);
        this.deviceProtocol.delete(input.path);
      }
      if (!input.skipProtocolProbe && this.deviceProtocol.has(input.path)) {
        const currentDevice = this.deviceList.find(d => d.path === input.path)?.device;
        if (!currentDevice || currentDevice !== this.probedDeviceObjects.get(input.path)) {
          // The OS re-enumerated the device since the probe (a replug/reboot we
          // may not have seen a disconnect event for) — the cached protocol can
          // no longer be trusted; re-probe on the wire below.
          this.deviceProtocol.delete(input.path);
        }
      }
      const cachedProtocol = this.deviceProtocol.get(input.path);
      if (
        !input.skipProtocolProbe &&
        cachedProtocol &&
        input.expectedProtocol &&
        cachedProtocol !== input.expectedProtocol
      ) {
        // The caller expects a different protocol than the cached probe result;
        // the cache is stale — drop it and re-probe on the wire below.
        this.deviceProtocol.delete(input.path);
      }
      if (!this.deviceProtocol.has(input.path)) {
        const usbDevice = this.deviceList.find(device => device.path === input.path)?.device;
        const protocolHint = input.expectedProtocol
          ? undefined
          : input.protocolHint ??
            this.deviceProtocolHints.get(input.path) ??
            inferProtocolHintFromUsbId(usbDevice?.vendorId, usbDevice?.productId);
        if (protocolHint) {
          this.deviceProtocolHints.set(input.path, protocolHint);
        }
        const detectedProtocol = await this.detectProtocol(
          input.path,
          input.expectedProtocol,
          protocolHint
        );
        this.assertRunning();
        this.confirmedDeviceProtocols.set(input.path, detectedProtocol);
        const probedDevice = this.deviceList.find(d => d.path === input.path)?.device;
        if (probedDevice) {
          this.probedDeviceObjects.set(input.path, probedDevice);
        }
      }
      this.assertRunning();
      this.acquiredPaths.add(input.path);
      this.logLifecycle('acquire', {
        phase: 'success',
        durationMs: Date.now() - startedAt,
        protocol: this.deviceProtocol.get(input.path) ?? null,
      });
      return await Promise.resolve(input.path);
    } catch (e) {
      this.logLifecycle('acquire', {
        phase: 'error',
        durationMs: Date.now() - startedAt,
        ...this.getDiagnosticError(e, input.path),
      });
      this.Log.debug('acquire error: ', e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      this.acquiredPaths.delete(input.path);
      try {
        await this.closeOpenDevice(input.path);
      } catch (cleanupError) {
        this.logLifecycle('acquire-cleanup', {
          phase: 'error',
          ...this.getDiagnosticError(cleanupError, input.path),
        });
      } finally {
        this.releaseIdentityProbeHandle(input.path);
        this.releaseNormalHandles(input.path);
      }
      throw e;
    }
  }

  /**
   * Determine protocol type after connect.
   * Probe Protocol V1 first with Initialize. If it does not answer in time,
   * fall back to a Protocol V2 Ping probe.
   */
  private createProtocolMismatchError(expected: ProtocolType) {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed, undefined, {
      expectedProtocol: expected,
    });
  }

  private createProtocolProbeTimeoutError(expected: ProtocolType, attempts: number) {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed, undefined, {
      expectedProtocol: expected,
      attempts,
    });
  }

  private createProtocolDetectionError() {
    return ERRORS.TypedError(HardwareErrorCode.TransportProtocolProbeFailed);
  }

  private async detectProtocol(
    path: string,
    expectedProtocol?: ProtocolType,
    protocolHint?: ProtocolType
  ): Promise<ProtocolType> {
    if (expectedProtocol === 'V1') {
      if (await this.probeProtocolV1(path)) {
        this.deviceProtocol.set(path, 'V1');
        return 'V1';
      }
      await this.closeConnectionAfterProbe(path);
      throw this.createProtocolMismatchError(expectedProtocol);
    }

    if (expectedProtocol === 'V2') {
      for (let attempt = 1; attempt <= EXPECTED_PROTOCOL_V2_PROBE_ATTEMPTS; attempt += 1) {
        if (await this.probeProtocolV2(path)) {
          this.deviceProtocol.set(path, 'V2');
          return 'V2';
        }
        if (attempt < EXPECTED_PROTOCOL_V2_PROBE_ATTEMPTS) {
          await this.resetConnectionAfterProbe(path);
          this.Log?.debug(
            `[WebUsbTransport] Protocol V2 probe timed out, retrying ${
              attempt + 1
            }/${EXPECTED_PROTOCOL_V2_PROBE_ATTEMPTS}`
          );
        } else {
          await this.closeConnectionAfterProbe(path);
        }
      }
      this.deviceProtocol.delete(path);
      throw this.createProtocolProbeTimeoutError(
        expectedProtocol,
        EXPECTED_PROTOCOL_V2_PROBE_ATTEMPTS
      );
    }

    // Protocol must be actively probed after connection. Name, PID, and descriptors only
    // influence probe order; a V2 hint probes V2 first and falls back to V1.
    const probeOrder: ProtocolType[] =
      protocolHint === 'V2' || this.deviceProtocol.get(path) === 'V2' ? ['V2', 'V1'] : ['V1', 'V2'];

    for (const [index, protocol] of probeOrder.entries()) {
      const detected =
        protocol === 'V1' ? await this.probeProtocolV1(path) : await this.probeProtocolV2(path);
      if (detected) {
        this.deviceProtocol.set(path, protocol);
        return protocol;
      }
      if (index < probeOrder.length - 1) {
        // A timed-out WebUSB transferIn cannot be cancelled in place. Closing and
        // reopening the device guarantees the next protocol probe cannot consume a
        // late response from the previous protocol generation.
        await this.resetConnectionAfterProbe(path);
      } else {
        await this.closeConnectionAfterProbe(path);
      }
    }

    this.deviceProtocol.delete(path);
    throw this.createProtocolDetectionError();
  }

  /**
   * Find device by path
   */
  async findDevice(path: string) {
    // If device list is empty, refresh it first
    if (this.deviceList.length === 0) {
      await this.getConnectedDevices();
    }

    let device = this.deviceList.find(d => d.path === path);

    // If device not found after first attempt, try refreshing the list once more
    if (device == null) {
      await this.getConnectedDevices();
      device = this.deviceList.find(d => d.path === path);

      if (device == null) {
        throw new Error('Action was interrupted.');
      }
    }

    return device.device;
  }

  /**
   * Connect to device with retry mechanism
   */
  async connect(path: string, first: boolean, options: WebUsbConnectOptions = {}) {
    const maxRetries = 5;
    for (let i = 0; i < maxRetries; i++) {
      this.assertRunning();
      const attempt = i + 1;
      const startedAt = Date.now();
      const connectionStrategy = this.shouldUseLegacyV1Connection(path, options)
        ? 'protocol-v1-legacy-1.1.31'
        : 'current';
      this.logLifecycle('connect-attempt', {
        phase: 'start',
        attempt,
        maxAttempts: maxRetries,
        first,
        connectionStrategy,
      });
      try {
        const result = await this.connectToDevice(path, first, options);
        this.logLifecycle('connect-attempt', {
          phase: 'success',
          attempt,
          maxAttempts: maxRetries,
          first,
          connectionStrategy,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch (e) {
        this.assertRunning();
        const isTerminalError =
          this.isHandleOwnershipError(e) ||
          (e instanceof HardwareError &&
            (e.errorCode === HardwareErrorCode.BridgeNeedsPermission ||
              e.errorCode === HardwareErrorCode.WebUsbDeviceAccessError));
        const willRetry = !isTerminalError && attempt < maxRetries;
        this.logLifecycle('connect-attempt', {
          phase: 'error',
          attempt,
          maxAttempts: maxRetries,
          first,
          connectionStrategy,
          durationMs: Date.now() - startedAt,
          willRetry,
          ...this.getDiagnosticError(e, path),
        });
        if (isTerminalError) {
          throw e;
        }
        if (!willRetry) {
          throw e;
        }
        await wait(i * 200);
      }
    }
  }

  private shouldUseLegacyV1Connection(path: string, options: WebUsbConnectOptions) {
    if (options.expectedProtocol) return options.expectedProtocol === 'V1';
    return !options.forceProtocolDetection && this.deviceProtocol.get(path) === 'V1';
  }

  /**
   * Discover vendor-class (0xFF) interface and its IN/OUT endpoint numbers from USB descriptors.
   * Falls back to legacy hardcoded values if no vendor interface is found.
   */
  private discoverEndpoints(device: USBDevice): DeviceEndpoints {
    for (const config of device.configurations) {
      for (const iface of config.interfaces) {
        for (const alt of iface.alternates) {
          if (alt.interfaceClass === 0xff) {
            let endpointIn = this.endpointId;
            let endpointOut = this.endpointId;
            for (const ep of alt.endpoints) {
              if (ep.direction === 'in') endpointIn = ep.endpointNumber;
              else endpointOut = ep.endpointNumber;
            }
            this.Log?.debug(
              `[WebUsbTransport] discovered vendor interface ${iface.interfaceNumber}, ` +
                `endpointIn=${endpointIn}, endpointOut=${endpointOut}`
            );
            return { interfaceNumber: iface.interfaceNumber, endpointIn, endpointOut };
          }
        }
      }
    }
    // Fallback: legacy hardcoded values
    this.Log?.debug('[WebUsbTransport] no vendor interface found, using defaults');
    return {
      interfaceNumber: this.interfaceId,
      endpointIn: this.endpointId,
      endpointOut: this.endpointId,
    };
  }

  /**
   * Connect to specific device.
   * Discovers interface/endpoint numbers from USB descriptors on first connection.
   */
  async connectToDevice(path: string, first: boolean, options: WebUsbConnectOptions = {}) {
    this.assertRunning();
    let device: USBDevice = await this.findDevice(path);
    if (this.identityProbe && this.identityProbeDevices.get(path) !== device) {
      await this.closeOpenDevice(path);
      this.releaseIdentityProbeHandle(path);
      this.claimIdentityProbeHandle(path, device);
    }
    if (!this.identityProbe) this.claimNormalHandle(path, device);
    this.assertHandleAvailable(device);
    if (!device.opened) {
      openingHandles.add(device);
      try {
        await this.runLoggedHandleOperation({
          operation: 'open',
          device,
          path,
          task: () => device.open(),
        });
      } catch (error) {
        return await this.throwWebUsbIoError(path, 'open', error);
      } finally {
        openingHandles.delete(device);
      }
    }

    if (this.shouldUseLegacyV1Connection(path, options)) {
      // Match the last V1-only WebUSB lifecycle from SDK 1.1.31. Legacy devices
      // configure before reset and keep the same USBDevice object afterwards.
      if (
        first ||
        !device.configuration ||
        device.configuration.configurationValue !== this.configurationId
      ) {
        await this.runLoggedHandleOperation({
          operation: 'selectConfiguration',
          device,
          path,
          task: () => device.selectConfiguration(this.configurationId),
        });
      }
      if (first) {
        try {
          await this.runLoggedHandleOperation({
            operation: 'reset',
            device,
            path,
            task: () => device.reset(),
          });
        } catch {
          this.assertRunning();
          // Reset is best-effort in 1.1.31; runLoggedHandleOperation already recorded the error.
        }
      }

      // Descriptor lookup is local-only and does not alter the 1.1.31 USB
      // operation order. Defaults remain available for legacy descriptors.
      const legacyEndpoints = this.discoverEndpoints(device);
      this.deviceEndpoints.set(path, legacyEndpoints);
      await this.claimDeviceInterface(path, device, legacyEndpoints);
      return;
    }

    // A port reset looks like a replug to the device: with USB Lock enabled, Pro2
    // locks itself and cancels a pending PIN prompt. Skip it when the previous V2
    // session on this handle ended cleanly.
    const reuseCleanLink = this.takeCleanProtocolV2Handle(path, device) && first;
    // A V1 packet retry continues an in-flight exchange. Preserve its endpoint
    // state as in the legacy transport; probing and V2 recovery still reset.
    if (!reuseCleanLink && (first || this.deviceProtocol.get(path) !== 'V1')) {
      try {
        await this.runLoggedHandleOperation({
          operation: 'reset',
          device,
          path,
          task: () => device.reset(),
        });
      } catch {
        this.assertRunning();
        // Reset remains best-effort; runLoggedHandleOperation already recorded the error.
      }
    }
    await this.getConnectedDevices();
    device = await this.findDevice(path);
    if (this.identityProbe && this.identityProbeDevices.get(path) !== device) {
      await this.closeOpenDevice(path);
      this.releaseIdentityProbeHandle(path);
      this.claimIdentityProbeHandle(path, device);
    }
    if (!this.identityProbe) this.claimNormalHandle(path, device);
    this.assertHandleAvailable(device);
    if (!device.opened) {
      openingHandles.add(device);
      try {
        await this.runLoggedHandleOperation({
          operation: 'open',
          device,
          path,
          task: () => device.open(),
        });
      } catch (error) {
        return await this.throwWebUsbIoError(path, 'open', error);
      } finally {
        openingHandles.delete(device);
      }
    }

    if (
      (first && !reuseCleanLink) ||
      !device.configuration ||
      device.configuration.configurationValue !== this.configurationId
    ) {
      await this.runLoggedHandleOperation({
        operation: 'selectConfiguration',
        device,
        path,
        task: () => device.selectConfiguration(this.configurationId),
      });
    }

    // Discover endpoints from USB descriptors; descriptors are not used for protocol selection.
    const endpoints = this.discoverEndpoints(device);
    this.deviceEndpoints.set(path, endpoints);
    await this.claimDeviceInterface(path, device, endpoints);
    await this.clearEndpointHalt(path, device, 'in', endpoints.endpointIn);
    await this.clearEndpointHalt(path, device, 'out', endpoints.endpointOut);
  }

  private takeCleanProtocolV2Handle(path: string, device: USBDevice) {
    const isClean = this.cleanProtocolV2Handles.get(path) === device;
    this.cleanProtocolV2Handles.delete(path);
    return isClean;
  }

  private async claimDeviceInterface(path: string, device: USBDevice, endpoints: DeviceEndpoints) {
    try {
      await this.runLoggedHandleOperation({
        operation: 'claimInterface',
        device,
        path,
        interfaceNumber: endpoints.interfaceNumber,
        task: () => device.claimInterface(endpoints.interfaceNumber),
      });
    } catch (error) {
      return this.throwWebUsbIoError(path, 'claimInterface', error);
    }
  }

  private assertHandleAvailable(device: USBDevice) {
    this.assertRunning();
    const normalOwner = normalHandleOwners.get(device);
    if (
      (normalOwner && normalOwner !== this) ||
      (identityProbeHandles.has(device) &&
        ![...this.identityProbeDevices.values()].includes(device))
    ) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, USB_DEVICE_IN_USE);
    }
  }

  private claimNormalHandle(path: string, device: USBDevice) {
    this.assertHandleAvailable(device);
    normalHandleOwners.set(device, this);
    this.normalDevices.set(device, path);
  }

  private releaseNormalHandles(path: string) {
    if (this.stopped) return;
    for (const [device, ownedPath] of this.normalDevices) {
      if (ownedPath === path && !device.opened) {
        // Do not expose a native handle to another transport while close failed.
        // A later release/stop can retry cleanup through normalDevices.
        normalHandleOwners.delete(device);
        this.normalDevices.delete(device);
      }
    }
  }

  private isHandleOwnershipError(error: unknown): error is HardwareError {
    return (
      error instanceof HardwareError &&
      error.errorCode === HardwareErrorCode.RuntimeError &&
      this.getErrorMessage(error).includes(USB_DEVICE_IN_USE)
    );
  }

  private claimIdentityProbeHandle(path: string, device: USBDevice) {
    this.assertRunning();
    if (
      device.opened ||
      openingHandles.has(device) ||
      identityProbeHandles.has(device) ||
      normalHandleOwners.has(device)
    ) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, USB_DEVICE_IN_USE);
    }
    identityProbeHandles.add(device);
    this.identityProbeDevices.set(path, device);
  }

  private releaseIdentityProbeHandle(path: string) {
    if (this.stopped) return;
    const device = this.identityProbeDevices.get(path);
    // A failed native close must not make an open probe handle available to other callers.
    if (device?.opened) {
      this.identityProbeCleanupPaths.add(path);
      return;
    }
    if (device) identityProbeHandles.delete(device);
    this.identityProbeDevices.delete(path);
    this.identityProbeCleanupPaths.delete(path);
  }

  private async closeOpenDevice(path: string) {
    if (this.stopped) return;
    const devices = this.identityProbe
      ? [this.identityProbeDevices.get(path)].filter(
          (device): device is USBDevice => device !== undefined
        )
      : [...this.normalDevices]
          .filter(([, ownedPath]) => ownedPath === path)
          .map(([device]) => device);
    let firstCloseError: unknown;
    for (const device of devices) {
      try {
        await this.closeDeviceHandle(path, device);
      } catch (error) {
        firstCloseError ??= error;
      }
    }
    if (firstCloseError) {
      throw firstCloseError instanceof Error
        ? firstCloseError
        : new Error(this.getErrorMessage(firstCloseError));
    }
  }

  private async closeDeviceHandle(path: string, current: USBDevice) {
    if (!current.opened) return;
    this.assertHandleAvailable(current);

    const endpoints = this.deviceEndpoints.get(path);
    const ifaceNum = endpoints?.interfaceNumber ?? this.interfaceId;
    if (this.getInterfaceClaimed(current, ifaceNum) === false) {
      this.logSkippedHandleOperation(
        'releaseInterface',
        current,
        'interface-not-claimed',
        ifaceNum
      );
    } else {
      try {
        await this.runLoggedHandleOperation({
          operation: 'releaseInterface',
          device: current,
          path,
          interfaceNumber: ifaceNum,
          task: () => current.releaseInterface(ifaceNum),
        });
      } catch (error) {
        this.Log?.debug('[WebUsbTransport] releaseInterface before reconnect failed:', error);
      }
    }
    this.assertHandleAvailable(current);
    try {
      await this.runLoggedHandleOperation({
        operation: 'close',
        device: current,
        path,
        task: () => current.close(),
      });
    } catch (error) {
      this.Log?.debug('[WebUsbTransport] close before reconnect failed:', error);
      throw error;
    }
  }

  private async clearEndpointHalt(
    path: string,
    device: USBDevice,
    direction: USBDirection,
    endpointNumber: number
  ) {
    this.assertHandleAvailable(device);
    try {
      await this.runLoggedHandleOperation({
        operation: direction === 'in' ? 'clearHaltIn' : 'clearHaltOut',
        device,
        path,
        endpointNumber,
        task: () => device.clearHalt(direction, endpointNumber),
      });
    } catch (error) {
      this.assertRunning();
      this.Log?.debug(
        `[WebUsbTransport] clearHalt ${direction} endpoint ${endpointNumber} failed, continuing:`,
        error
      );
    }
  }

  /**
   * With the protocol cache surviving release(), deviceProtocol presence no
   * longer implies an active session. Guard call()/post() explicitly so a
   * post-release straggler fails fast instead of silently reopening the device
   * and driving it outside any session (pre-cache behavior: the deleted
   * protocol entry produced the same fail-fast).
   */
  private assertAcquired(path: string) {
    this.assertRunning();
    if (!this.acquiredPaths.has(path)) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, `Device is not acquired for ${path}`);
    }
  }

  async post(session: string, name: string, data: Record<string, unknown>) {
    this.assertAcquired(session);
    if (this.deviceProtocol.get(session) === 'V2') {
      // Nothing reads a reply to flow control, so this session cannot end cleanly.
      const unread = this.unreadProtocolV2Responses.get(session);
      if (unread) unread.count += 1;
      await this.sendProtocolV2UsbFlowControl(session, name, data);
      return;
    }
    await this.call(session, name, data);
  }

  private getErrorMessage(error: unknown) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    if (typeof error === 'object' && 'message' in error) {
      const { message } = error as { message?: unknown };
      return typeof message === 'string' ? message : String(message ?? '');
    }
    return String(error);
  }

  private getErrorName(error: unknown) {
    if (typeof error === 'object' && error && 'name' in error) {
      const { name } = error as { name?: unknown };
      return typeof name === 'string' ? name : String(name ?? '');
    }
    return '';
  }

  private isWebUsbIoHardwareError(error: unknown): error is HardwareError {
    return (
      error instanceof HardwareError &&
      (error.errorCode === HardwareErrorCode.BridgeDeviceDisconnected ||
        error.errorCode === HardwareErrorCode.BridgeNeedsPermission ||
        error.errorCode === HardwareErrorCode.WebUsbDeviceAccessError)
    );
  }

  private async isDeviceStillEnumerated(path: string): Promise<boolean | undefined> {
    if (!this.usb) return undefined;
    try {
      const devices = await this.usb.getDevices();
      return devices.some(device => resolveOneKeyUsbDevicePath(device) === path);
    } catch (error) {
      this.Log?.debug('[WebUsbTransport] failed to verify WebUSB device presence:', error);
      return undefined;
    }
  }

  private async throwWebUsbIoError(
    path: string,
    operation: WebUsbOperation,
    error: unknown
  ): Promise<never> {
    this.assertRunning();
    if (this.isHandleOwnershipError(error) || this.isWebUsbIoHardwareError(error)) throw error;
    if (error instanceof ProtocolV2LinkError && error.code !== 'io') throw error;

    const nativeError = error instanceof ProtocolV2LinkError ? error.cause ?? error : error;
    if (this.isWebUsbIoHardwareError(nativeError)) throw nativeError;

    const nativeErrorName = this.getErrorName(nativeError);
    const nativeErrorMessage = this.getErrorMessage(nativeError);
    // SecurityError alone may indicate a protected interface, not OS permissions.
    if (this.isWebUsbPermissionDeniedMessage(nativeErrorMessage)) {
      throw ERRORS.TypedError(HardwareErrorCode.BridgeNeedsPermission, nativeErrorMessage, {
        operation,
        nativeErrorName: nativeErrorName || undefined,
        nativeErrorMessage,
      });
    }
    const disconnectedByMessage =
      /(?:device )?disconnected|device not found|action was interrupted/i.test(
        `${nativeErrorName}: ${nativeErrorMessage}`
      );
    const stillEnumerated = disconnectedByMessage
      ? false
      : await this.isDeviceStillEnumerated(path);
    const errorCode =
      disconnectedByMessage || stillEnumerated === false
        ? HardwareErrorCode.BridgeDeviceDisconnected
        : HardwareErrorCode.WebUsbDeviceAccessError;

    throw ERRORS.TypedError(errorCode, nativeErrorMessage || undefined, {
      operation,
      nativeErrorName: nativeErrorName || undefined,
      nativeErrorMessage: nativeErrorMessage || undefined,
    });
  }

  private isWebUsbPermissionDeniedMessage(message: string) {
    return /LIBUSB_ERROR_ACCESS|\b(?:access|permission) denied\b/i.test(message);
  }

  private isRetryablePacketIoError(error: unknown) {
    if (this.stopped) return false;
    if (this.isHandleOwnershipError(error) || this.isWebUsbIoHardwareError(error)) return false;
    const message = this.getErrorMessage(error).toLowerCase();
    if (this.isWebUsbPermissionDeniedMessage(message)) return false;
    return (
      message.includes('transferout') ||
      message.includes('transferin') ||
      message.includes('usbdevice') ||
      message.includes('disconnected') ||
      message.includes('device not found') ||
      message.includes('action was interrupted') ||
      message.includes('networkerror')
    );
  }

  private async reconnectForPacketIoRetry(
    path: string,
    direction: 'in' | 'out',
    attempt: number,
    error: unknown
  ) {
    this.Log.debug(
      `[WebUsbTransport] transfer${direction} failed, retry ${attempt}/${PACKET_IO_MAX_RETRIES}: ${this.getErrorMessage(
        error
      )}`
    );
    // The device dropped off the bus mid-call and may have rebooted into a
    // different mode. The in-flight retry keeps the known protocol, but the
    // next acquire must re-probe — this also self-heals a stale cache when the
    // USB disconnect event itself was missed.
    this.staleProtocolPaths.add(path);
    await wait(attempt * PACKET_IO_RETRY_DELAY);
    this.assertRunning();

    try {
      const currentDevice = await this.findDevice(path);
      this.assertHandleAvailable(currentDevice);
      if (currentDevice.opened) {
        const endpoints = this.deviceEndpoints.get(path);
        const ifaceNum = endpoints?.interfaceNumber ?? this.interfaceId;
        if (this.getInterfaceClaimed(currentDevice, ifaceNum) === false) {
          this.logSkippedHandleOperation(
            'releaseInterface',
            currentDevice,
            'interface-not-claimed',
            ifaceNum
          );
        } else {
          try {
            await this.runLoggedHandleOperation({
              operation: 'releaseInterface',
              device: currentDevice,
              path,
              interfaceNumber: ifaceNum,
              task: () => currentDevice.releaseInterface(ifaceNum),
            });
          } catch (releaseError) {
            this.Log.debug('[WebUsbTransport] releaseInterface before retry error:', releaseError);
          }
        }
        this.assertHandleAvailable(currentDevice);
        await this.runLoggedHandleOperation({
          operation: 'close',
          device: currentDevice,
          path,
          task: () => currentDevice.close(),
        });
      }
    } catch (closeError) {
      this.assertRunning();
      if (this.isHandleOwnershipError(closeError)) throw closeError;
      this.Log.debug('[WebUsbTransport] close device before retry error:', closeError);
    }

    await this.getConnectedDevices();
    await this.connect(path, false);
  }

  private getTransferInData(result: USBInTransferResult): DataView {
    if (result.status !== 'ok') {
      throw new Error(`transferIn status: ${String(result.status)}`);
    }
    if (!result.data || result.data.byteLength === 0) {
      throw new Error('transferIn no data');
    }
    return result.data;
  }

  private toArrayBuffer(buffer: ArrayBufferLike): ArrayBuffer {
    if (buffer instanceof ArrayBuffer) {
      return buffer;
    }
    const copied = new Uint8Array(buffer.byteLength);
    copied.set(new Uint8Array(buffer));
    return copied.buffer;
  }

  private async transferOutWithRetry(path: string, packet: Uint8Array) {
    let lastError: unknown;
    for (let attempt = 1; attempt <= PACKET_IO_MAX_RETRIES; attempt += 1) {
      try {
        await this.transferOutOnce(path, packet);
        return;
      } catch (error) {
        lastError = error;
        const shouldRetry = attempt < PACKET_IO_MAX_RETRIES && this.isRetryablePacketIoError(error);
        if (!shouldRetry) {
          return this.throwWebUsbIoError(path, 'transferOut', error);
        }
        try {
          await this.reconnectForPacketIoRetry(path, 'out', attempt, error);
        } catch (reconnectError) {
          this.assertRunning();
          if (this.isHandleOwnershipError(reconnectError)) throw reconnectError;
          lastError = reconnectError;
          this.Log.debug(
            `[WebUsbTransport] transferout reconnect failed on retry ${attempt}/${PACKET_IO_MAX_RETRIES}: ${this.getErrorMessage(
              reconnectError
            )}`
          );
        }
      }
    }
    return this.throwWebUsbIoError(path, 'transferOut', lastError);
  }

  private async transferOutOnce(path: string, packet: Uint8Array) {
    const device = await this.findDevice(path);
    if (!device.opened) {
      await this.connect(path, false);
    }
    const endpoints = this.deviceEndpoints.get(path);
    const endpointOut = endpoints?.endpointOut ?? this.endpointId;
    const transferBuffer = this.toArrayBuffer(
      packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.byteLength)
    );
    this.assertHandleAvailable(device);
    const result = await device.transferOut(endpointOut, transferBuffer);
    this.assertHandleAvailable(device);
    if (result.status !== 'ok') {
      return this.throwWebUsbIoError(
        path,
        'transferOut',
        new Error(`transferOut status: ${String(result.status)}`)
      );
    }
  }

  private async transferInWithRetry(
    path: string,
    length: number,
    cancelToken?: TransferCancelToken
  ): Promise<DataView> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= PACKET_IO_MAX_RETRIES; attempt += 1) {
      if (cancelToken?.cancelled) {
        throw new Error('transferIn cancelled');
      }
      try {
        const device = await this.findDevice(path);
        if (!device.opened) {
          await this.connect(path, false);
        }
        const endpoints = this.deviceEndpoints.get(path);
        const endpointIn = endpoints?.endpointIn ?? this.endpointId;
        this.assertHandleAvailable(device);
        const result = await device.transferIn(endpointIn, length);
        this.assertHandleAvailable(device);
        return this.getTransferInData(result);
      } catch (error) {
        lastError = error;
        if (cancelToken?.cancelled) {
          throw error;
        }
        const shouldRetry = attempt < PACKET_IO_MAX_RETRIES && this.isRetryablePacketIoError(error);
        if (!shouldRetry) {
          return this.throwWebUsbIoError(path, 'transferIn', error);
        }
        try {
          await this.reconnectForPacketIoRetry(path, 'in', attempt, error);
        } catch (reconnectError) {
          this.assertRunning();
          if (this.isHandleOwnershipError(reconnectError)) throw reconnectError;
          lastError = reconnectError;
          this.Log.debug(
            `[WebUsbTransport] transferin reconnect failed on retry ${attempt}/${PACKET_IO_MAX_RETRIES}: ${this.getErrorMessage(
              reconnectError
            )}`
          );
        }
      }
    }
    return this.throwWebUsbIoError(path, 'transferIn', lastError);
  }

  private async transferInOnce(path: string, length: number): Promise<DataView> {
    const device = await this.findDevice(path);
    if (!device.opened) {
      throw new Error('USBDevice is not open for transferIn');
    }
    const endpoints = this.deviceEndpoints.get(path);
    const endpointIn = endpoints?.endpointIn ?? this.endpointId;
    this.assertHandleAvailable(device);
    const result = await device.transferIn(endpointIn, length);
    this.assertHandleAvailable(device);
    return this.getTransferInData(result);
  }

  private async closeConnectionAfterProbe(path: string) {
    await this.rotateProtocolV2UsbGeneration(path, 'WebUSB protocol probe reset');
    await this.closeOpenDevice(path);
  }

  private async resetConnectionAfterProbe(path: string) {
    await this.closeConnectionAfterProbe(path);
    await this.getConnectedDevices();
    await this.connect(path, false);
  }

  private async withProtocolReadTimeout<T>(
    path: string,
    promise: Promise<T>,
    timeoutMs: number,
    protocol: ProtocolType,
    onTimeout?: () => void
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const waitForeverAfterTimeout = () => new Promise<never>(() => {});
    const guardedPromise = promise.then(
      value => (timedOut ? waitForeverAfterTimeout() : value),
      error => {
        if (timedOut) {
          return waitForeverAfterTimeout();
        }
        throw error;
      }
    );
    try {
      return await Promise.race([
        guardedPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(async () => {
            timedOut = true;
            onTimeout?.();
            if (protocol === 'V1') {
              try {
                await this.resetConnectionAfterProbe(path);
              } catch (error) {
                this.Log.debug('[WebUsbTransport] reset after Protocol V1 timeout failed:', error);
              }
            }
            reject(new Error(`Protocol ${protocol} read timeout after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async probeProtocolV1(path: string) {
    if (!this.messages) {
      return false;
    }

    try {
      // Initialize aborts on-device setup; protocol probing must remain read-only.
      const response = await this.callProtocolV1(
        path,
        'GetFeatures',
        {},
        {
          timeoutMs: PROTOCOL_V1_PROBE_TIMEOUT,
        }
      );
      return response.type === 'Features';
    } catch (error) {
      if (this.isWebUsbIoHardwareError(error)) throw error;
      return false;
    }
  }

  private async probeProtocolV2(path: string) {
    if (!this.messages || !this.messagesV2) {
      return false;
    }

    return probeProtocolV2Helper({
      call: (name, data, options) => this.callProtocolV2(path, name, data, options),
      timeoutMs: PROTOCOL_V2_PROBE_TIMEOUT,
      logger: this.Log,
      logPrefix: 'ProtocolV2 WebUSB',
      shouldRethrow: error => this.isWebUsbIoHardwareError(error),
    });
  }

  /**
   * Call device method — branches to Protocol V1 or Protocol V2 based on active probe.
   */
  async call(
    path: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    if (this.messages == null) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }
    this.assertAcquired(path);

    const device = await this.findDevice(path);
    if (!device) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceNotFound);
    }

    const protocol = this.deviceProtocol.get(path);
    if (!protocol) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `Device protocol has not been detected for ${path}`
      );
    }

    if (protocol === 'V2') {
      return this.callProtocolV2(path, name, data, options);
    }

    return this.callProtocolV1(path, name, data, options);
  }

  private async callProtocolV1(
    path: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    const { messages } = this;
    if (!messages) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }

    const encodeBuffers = ProtocolV1.encodeMessageChunks(messages, name, data);

    for (const buffer of encodeBuffers) {
      const newArray: Uint8Array = new Uint8Array(PACKET_SIZE);
      newArray[0] = REPORT_ID;
      newArray.set(new Uint8Array(buffer), 1);
      await this.transferOutWithRetry(path, newArray);
    }

    const resData = await this.receiveData(path, options?.timeoutMs);
    if (typeof resData !== 'string') {
      throw ERRORS.TypedError(HardwareErrorCode.NetworkError, 'Returning data is not string.');
    }
    const jsonData = ProtocolV1.decodeMessage(messages, resData);
    return check.call(jsonData);
  }

  /**
   * Send/receive a single call over Protocol V2 (0x5A framing).
   *
   * Encoding:  protobuf message → 2-byte LE messageTypeId + pb bytes → Protocol V2 frame
   * Decoding:  Protocol V2 frame → messageTypeId + pb bytes → protobuf message
   */
  private async callProtocolV2(
    path: string,
    name: string,
    data: Record<string, unknown>,
    options?: TransportCallOptions
  ) {
    const unread = this.unreadProtocolV2Responses.get(path);
    if (unread) unread.count += 1;
    try {
      return await this.callProtocolV2Usb(path, name, data, options);
    } catch (error) {
      if (!(error instanceof ProtocolV2LinkError) || error.code !== 'io') throw error;
      const operation = error.message.includes(' USB write failed:') ? 'transferOut' : 'transferIn';
      return await this.throwWebUsbIoError(path, operation, error);
    } finally {
      // A write-only call returns before its response arrives.
      if (unread && !options?.returnAfterWrite) unread.count -= 1;
    }
  }

  /**
   * Receive data from device
   */
  async receiveData(path: string, timeoutMs?: number) {
    const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
    const readPacket = async () => {
      const cancelToken = { cancelled: false };
      const transferIn = this.transferInWithRetry(path, PACKET_SIZE, cancelToken);
      return deadline
        ? this.withProtocolReadTimeout(
            path,
            transferIn,
            Math.max(deadline - Date.now(), 1),
            'V1',
            () => {
              cancelToken.cancelled = true;
            }
          )
        : transferIn;
    };

    const firstPacketData = await readPacket();
    const firstData = this.toArrayBuffer(firstPacketData.buffer.slice(1));
    const { length, typeId, restBuffer } = ProtocolV1.decodeFirstChunk(firstData);

    // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
    const lengthWithHeader = Number(length + HEADER_LENGTH);
    const decoded = new ByteBuffer(lengthWithHeader);
    decoded.writeUint16(typeId);
    decoded.writeUint32(length);
    if (length) {
      decoded.append(restBuffer);
    }

    while (decoded.offset < lengthWithHeader) {
      const packetData = await readPacket();
      const buffer = this.toArrayBuffer(packetData.buffer.slice(1));
      if (lengthWithHeader - decoded.offset >= PAYLOAD_SIZE) {
        decoded.append(buffer);
      } else {
        decoded.append(buffer.slice(0, lengthWithHeader - decoded.offset));
      }
    }
    decoded.reset();
    return decoded.toString('hex');
  }

  /**
   * Release device
   */
  async release(path: string) {
    const startedAt = Date.now();
    this.logLifecycle('release', { phase: 'start' });
    // A failed V2 link has already dropped its deviceProtocol entry, so it never
    // counts as clean. Read both before the invalidation below clears them.
    const cleanHandle =
      this.acquiredPaths.has(path) &&
      this.deviceProtocol.get(path) === 'V2' &&
      this.unreadProtocolV2Responses.get(path)?.count === 0
        ? this.probedDeviceObjects.get(path)
        : undefined;
    this.acquiredPaths.delete(path);
    try {
      await this.invalidateProtocolV2UsbLink(path, 'WebUSB transport released');
      await this.closeOpenDevice(path);
      if (cleanHandle && !this.staleProtocolPaths.has(path)) {
        this.cleanProtocolV2Handles.set(path, cleanHandle);
      }
      this.logLifecycle('release', {
        phase: 'success',
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.logLifecycle('release', {
        phase: 'error',
        durationMs: Date.now() - startedAt,
        ...this.getDiagnosticError(error, path),
      });
      throw error;
    } finally {
      this.releaseIdentityProbeHandle(path);
      this.releaseNormalHandles(path);
    }
    // Keep deviceProtocol/deviceProtocolHints across release: the probe result is a
    // physical-device property, so the next acquire can skip the wire-level probe.
    // V2 entries are still dropped by onProtocolV2UsbLinkInvalidated via the link
    // invalidation above, and any entry is re-probed after a USB disconnect or a
    // transfer-level reconnect (see markProtocolStale).
    this.deviceEndpoints.delete(path);
  }

  protected getProtocolV2UsbSchemas(): ProtocolV2Schemas {
    if (!this.messages || !this.messagesV2) {
      throw ERRORS.TypedError(HardwareErrorCode.TransportNotConfigured);
    }
    return {
      protocolV1: this.messages,
      protocolV2: this.messagesV2,
    };
  }

  protected getProtocolV2UsbLogger() {
    return this.Log;
  }

  protected async writeProtocolV2UsbPacket(
    path: string,
    frame: Uint8Array,
    _context: ProtocolV2CallContext
  ): Promise<void> {
    await this.transferOutOnce(path, frame);
  }

  protected async readProtocolV2UsbPacket(
    path: string,
    _context: ProtocolV2CallContext
  ): Promise<Uint8Array> {
    const dataView = await this.transferInOnce(path, PROTOCOL_V2_FRAME_MAX_BYTES);
    return new Uint8Array(
      this.toArrayBuffer(
        dataView.buffer.slice(dataView.byteOffset, dataView.byteOffset + dataView.byteLength)
      )
    );
  }

  protected async resetProtocolV2UsbNativeLink(path: string, _reason: string): Promise<void> {
    await this.closeOpenDevice(path);
  }

  protected onProtocolV2UsbLinkInvalidated(path: string, reason: string) {
    this.deviceProtocol.delete(path);
    this.Log?.debug(`[WebUsbTransport] Protocol V2 link invalidated: ${path}`, reason);
  }

  protected createProtocolV2UsbTimeoutError(name: string, timeoutMs: number): Error {
    return new ProtocolV2LinkError(
      'response-timeout',
      `Protocol V2 response timeout after ${timeoutMs}ms for ${name}`
    );
  }

  /**
   * Expose the detected protocol type for a given device path.
   * Used by upper layers (e.g. TransportManager) to select the correct schema.
   */
  getProtocolType(path: string): ProtocolType | undefined {
    return this.deviceProtocol.get(path);
  }
}
