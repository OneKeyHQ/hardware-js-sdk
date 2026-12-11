import type EventEmitter from 'events';

export const TRANSPORT_EVENT = {
  DEVICE_DISCONNECT: 'transport-device-disconnect',
} as const;

export type TransportDeviceDisconnectEvent = {
  id: string;
  connectId: string;
  name: string | null;
};

export type ProtocolType = 'V1' | 'V2';

export type OneKeyDeviceCommType =
  | 'usb'
  | 'webusb'
  | 'ble'
  | 'webble'
  | 'electron-ble'
  | 'bridge'
  | 'emulator';

export type OneKeyUsbDeviceInfo = {
  path: string;
};

export type OneKeyDeviceInfoWithSession = OneKeyUsbDeviceInfo & {
  session?: string | null;
  debugSession?: string | null;
  debug: boolean;
};

export type OneKeyMobileDeviceInfo = {
  id: string;
  name: string | null;
  /**
   * Color letter of the serial number ('A'-'Z') from the Pro2 / Neo BLE advertisement,
   * possibly seen in an earlier scan. Set by the React Native and Electron BLE
   * transports; absent when unknown.
   */
  bleColorCode?: string;
};

export type OneKeyDeviceInfoBase = {
  commType: OneKeyDeviceCommType;
};

// TODO: sorting type by communication type
export type OneKeyDeviceInfo = OneKeyDeviceInfoBase &
  OneKeyDeviceInfoWithSession &
  OneKeyMobileDeviceInfo & {
    protocolType?: ProtocolType;
  };

export type AcquireInput = {
  path?: string;
  previous?: string | null;
  uuid?: string;
  forceCleanRunPromise?: boolean;
  expectedProtocol?: ProtocolType;
  protocolHint?: ProtocolType;
  /**
   * Explicit recovery/discovery (e.g. detectDeviceConnectProtocol): the
   * transport must probe the protocol on the wire, bypassing any cached result.
   */
  forceProtocolDetection?: boolean;
  /** Reuse expectedProtocol only when this transport previously confirmed it for the same endpoint. */
  skipProtocolProbe?: boolean;
  /** Connection-only acquire: never send a session-resetting Initialize wake during probing. */
  onlyConnectBleDevice?: boolean;
  /** Optional cancellation signal checked before sending a session-resetting wake. */
  abortSignal?: AbortSignal;
};

export type MessageFromOneKey = { type: string; message: Record<string, any> };

export type TransportWriteMetrics = {
  elapsedMs: number;
  frameBytes: number;
};

/**
 * Supplies the remaining chunks of one file for an ordered FilesystemFileWrite pipeline.
 * The call's request data is the first chunk; `next` returns the following chunk in offset
 * order, or undefined to stop. The call then resolves with the last confirmation (or the
 * device Failure), so the caller must check `processed_byte` for completeness. Callbacks
 * should not throw: an error escapes with chunks still in flight and invalidates the link.
 */
export type ProtocolV2FileWritePipeline = {
  next: () => Promise<Record<string, unknown> | undefined>;
  /** Called for each chunk after the device confirms it, in offset order. */
  onResponse: (response: MessageFromOneKey) => void;
};

export type TransportCallOptions = {
  timeoutMs?: number;
  expectedTypes?: string[];
  intermediateTypes?: string[];
  onIntermediateResponse?: (response: MessageFromOneKey) => void;
  /** Called after the complete request frame has been submitted to the transport. */
  onWriteCompleted?: (metrics: TransportWriteMetrics) => void;
  /** Resolve after the complete request frame is written without waiting for a response. */
  returnAfterWrite?: boolean;
  /** Observe the delayed terminal response of a write-only call while a later call is active. */
  onResponseAfterWrite?: (response: MessageFromOneKey) => void;
  /** Prefer acknowledged BLE characteristic writes for this call when supported. */
  writeWithResponse?: boolean;
  /**
   * Protocol V2 only: keep up to PROTOCOL_V2_FILE_WRITE_PIPELINE_WINDOW ordered
   * FilesystemFileWrite frames of one file in flight within this call. `timeoutMs`
   * bounds each frame write and each response instead of the whole file.
   */
  fileWritePipeline?: ProtocolV2FileWritePipeline;
  /**
   * Explicit opt-in from Core when waiting for unbounded on-device user interaction
   * (e.g. ButtonAck / PinMatrixAck / PassphraseAck). Non-interactive V1 calls remain
   * finitely bounded.
   */
  waitForUserInteraction?: boolean;
};

type ITransportInitFn = (
  logger?: any,
  emitter?: EventEmitter,
  plugin?: LowlevelTransportSharedPlugin
) => Promise<string>;

export type TransportReleaseOptions = {
  /**
   * Keep a reusable Protocol V2 subscription/link during the transport's normal
   * idle window without requesting a long busy keep-alive session.
   */
  retainLink?: boolean;
};

export type Transport = {
  enumerate(): Promise<Array<OneKeyDeviceInfo>>;
  listen(old?: Array<OneKeyDeviceInfo>): Promise<Array<OneKeyDeviceInfo>>;
  acquire(input: AcquireInput): Promise<string>;
  /**
   * `keepSession` tells a transport that the caller intends to keep using this
   * device across calls (firmware update, batched signing). Transports that
   * hold the link open may use it to pick a longer idle window; the rest ignore it.
   * `options.retainLink` allows BLE transports to reuse a Protocol V2 link during
   * their normal idle window without extending busy keep-alive timers.
   */
  release(
    session: string,
    onclose: boolean,
    keepSession?: boolean,
    options?: TransportReleaseOptions
  ): Promise<void>;
  configure(signedData: JSON | string): Promise<void>;
  configureProtocolV2?: (signedData: JSON | string) => Promise<void> | void;
  call(
    session: string,
    name: string,
    data: Record<string, any>,
    options?: TransportCallOptions
  ): Promise<MessageFromOneKey>;
  post(session: string, name: string, data: Record<string, any>): Promise<void>;
  read(session: string): Promise<MessageFromOneKey>;
  cancel(session?: string): Promise<void>;

  // Optional: returns a promise that settles when an in-flight user permission
  // prompt (e.g. Android USB Host permission dialog) finishes, so Core's
  // connection timeout can budget the user prompt separately from probing.
  getPermissionWaitPromise?: () => Promise<void> | undefined;

  // Optional: cumulative milliseconds spent awaiting user permission prompts,
  // allowing Core to credit permission wait time when a prompt clears shortly
  // before the connection deadline so probing keeps its full timeout budget.
  getPermissionWaitTimeMs?: () => number;

  // Optional: reports whether an attached USB device was explicitly denied
  // permission by the user in this plug session, so Core can surface a
  // permission error instead of DeviceNotFound.
  hasDeniedUsbPermission?: () => boolean;

  // reset the session of the transport
  // used to reset the session of the transport when the session is not valid
  disconnect?: (session: string) => Promise<void>;

  // Returns the protocol type for a given device path.
  // Single-protocol transports (HTTP, emulator, etc.) return 'V1'.
  // Protocol V2-capable transports return the probed protocol for each device,
  // or undefined before protocol detection succeeds.
  getProtocolType: (path: string) => ProtocolType | undefined;

  // web-usb, web-bluetooth request device
  promptDeviceAccess?: () => Promise<USBDevice | BluetoothDevice | null>;

  // resolves when the transport can be used; rejects when it cannot
  init: ITransportInitFn;
  stop(): void | Promise<void>;

  configured: boolean;
  version: string;
  name: string;
  activeName?: string;

  isOutdated: boolean;
};

export type LowLevelDevice = OneKeyDeviceInfoBase & { id: string; name: string };
export type LowlevelTransportSharedPlugin = {
  enumerate: () => Promise<LowLevelDevice[]>;
  send: (uuid: string, data: string, options?: { withoutResponse?: boolean }) => Promise<void>;
  receive: (uuid?: string) => Promise<string>;
  connect: (uuid: string) => Promise<void>;
  disconnect: (uuid: string) => Promise<void>;
  /** Maximum Protocol V2 bytes accepted by one BLE characteristic write. */
  getProtocolV2PacketCapacity?: (uuid: string) => number | undefined | Promise<number | undefined>;

  init: () => Promise<void>;
  version: string;
};
