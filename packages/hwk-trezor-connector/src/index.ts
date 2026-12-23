import {
  DEVICE,
  EConnectorInteraction,
  HardwareErrorCode,
  UI_REQUEST,
  UI_REQUEST_CANCELLED_TAG,
  UI_RESPONSE,
  UiRequestRegistry,
  abortWithReason,
  assertTrezorDeviceIdentity,
  createHwkError,
  isKnownNonTargetHardwareVendor,
  serializeConnectorError,
} from '@onekeyfe/hwk-adapter-core';
import {
  type TrezorByteTransport,
  type TrezorDebugLogLevel,
  TrezorDeviceSession,
  TrezorFailureError,
  type TrezorPassphraseMode,
  type TrezorThpCredentials,
  type TrezorThpSessionOptions,
  filterTrezorDebugLogEntry,
} from '@onekeyfe/hwk-trezor-core';

import {
  btcGetAddress,
  btcGetMasterFingerprint,
  btcGetPublicKey,
  btcSignMessage,
  btcSignPsbt,
  btcSignTransaction,
  evmGetAddress,
  evmSignMessage,
  evmSignTransaction,
  evmSignTypedData,
  readNumber,
  readString,
  solGetAddress,
  solSignMessage,
  solSignTransaction,
  tronGetAddress,
  tronSignMessage,
  tronSignTransaction,
} from './chains';

import type {
  ConnectionType,
  ConnectorCallResult,
  ConnectorConnectOptions,
  ConnectorDevice,
  ConnectorEventMap,
  ConnectorEventType,
  ConnectorSession,
  IConnector,
} from '@onekeyfe/hwk-adapter-core';

export {
  filterTrezorDebugLogEntry,
  sanitizeTrezorDebugLogData,
  shouldLogTrezorDebugEntry,
  type TrezorDebugLogger,
  type TrezorDebugLogEntry,
  type TrezorDebugLogLevel,
} from '@onekeyfe/hwk-trezor-core';

type EventHandler<K extends ConnectorEventType> = (data: ConnectorEventMap[K]) => void;

export type TrezorConnectorByteTransport = TrezorByteTransport & {
  initializeSession?(session: TrezorDeviceSession): Promise<Record<string, unknown>>;
  reconnect?(): Promise<void>;
  close?(): Promise<void>;
  /**
   * Subscribe to physical-disconnect events from the underlying transport
   * (e.g. BLE link drop). Returns an unsubscribe function.
   */
  onDisconnect?(handler: () => void): () => void;
};

export type TrezorConnectorBaseOptions = {
  connectionType?: ConnectionType;
  chunkSize?: number;
  thp?: TrezorThpSessionOptions;
  deviceSessionFactory?: (params: {
    transport: TrezorConnectorByteTransport;
    connectionType: ConnectionType;
    chunkSize: number;
    thp?: TrezorThpSessionOptions;
  }) => TrezorDeviceSession;
};

type TrezorSession = {
  sessionId: string;
  device: ConnectorDevice;
  transport: TrezorConnectorByteTransport;
  deviceSession: TrezorDeviceSession;
  features: Record<string, unknown>;
  unverifiedFeatures?: Record<string, unknown>;
  pendingFeatures?: { id: number; features: Record<string, unknown> };
  unsubscribeDisconnect?: () => void;
  cancelUi?: (reason?: Error) => void;
  abortController: AbortController;
  thpExchangeActive?: boolean;
};

const disconnectError = (message: string): Error =>
  createHwkError({ code: HardwareErrorCode.DeviceDisconnected, message });

function isUiCancelledError(error: unknown): boolean {
  const typed = error as { _tag?: unknown; cause?: unknown } | null | undefined;
  if (typed?._tag === UI_REQUEST_CANCELLED_TAG) return true;
  return Boolean(typed?.cause && typed.cause !== error && isUiCancelledError(typed.cause));
}

type RequiredDeviceCapability = {
  name: string;
  value: number;
};

type TrezorCreateSessionParams = {
  deriveCardano?: boolean;
  passphraseMode?: TrezorPassphraseMode;
};

type TrezorMessageResponse = {
  type: string;
  message: Record<string, unknown>;
};

const DEVICE_CAPABILITY = {
  Tron: { name: 'Capability_Tron', value: 24 },
} as const satisfies Record<string, RequiredDeviceCapability>;

const REQUIRED_DEVICE_CAPABILITIES: Partial<Record<string, RequiredDeviceCapability[]>> = {
  tronGetAddress: [DEVICE_CAPABILITY.Tron],
  tronSignTransaction: [DEVICE_CAPABILITY.Tron],
};

function normalizePassphraseMode(passphraseMode: unknown): TrezorPassphraseMode {
  if (passphraseMode === undefined) return 'prompt';
  if (passphraseMode === 'prompt' || passphraseMode === 'empty') return passphraseMode;
  throw createHwkError({
    code: HardwareErrorCode.InvalidParams,
    message: `Invalid Trezor passphrase mode: ${String(passphraseMode)}`,
  });
}

function getTrezorResponseMessage(response: unknown): Record<string, unknown> {
  const message = (response as TrezorMessageResponse | undefined)?.message;
  if (message && typeof message === 'object') {
    return message;
  }
  return {};
}

function getSessionFeatures(session: TrezorSession): Record<string, unknown> {
  const { features } = session.deviceSession;
  return features && features !== session.unverifiedFeatures ? features : session.features;
}

const AUTHENTICITY_PROOF_CHUNK_SIZE = 500;
const MAX_AUTHENTICITY_PROOF_PART_SIZE = 64 * 1024;
const MAX_AUTHENTICITY_CERTIFICATE_COUNT = 4;

type AuthenticityProofSizes = {
  optiga_certificates?: number[];
  optiga_signature?: number;
  tropic_certificates?: number[];
  tropic_signature?: number;
  mcu_certificates?: number[];
  mcu_signature?: number;
};

const validateAuthenticityProofPartSize = (size: unknown): number => {
  if (
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_AUTHENTICITY_PROOF_PART_SIZE
  ) {
    throw createHwkError({
      code: HardwareErrorCode.UnknownError,
      message: `Invalid Trezor authenticity proof part size: ${String(size)}`,
    });
  }
  return size;
};

const readAuthenticityProofPart = async ({
  deviceSession,
  proofType,
  index,
  size,
}: {
  deviceSession: TrezorDeviceSession;
  proofType: number;
  index?: number;
  size: number;
}): Promise<string> => {
  const expectedSize = validateAuthenticityProofPartSize(size);
  let offset = 0;
  let result = '';
  while (offset < expectedSize) {
    const requestedSize = Math.min(AUTHENTICITY_PROOF_CHUNK_SIZE, expectedSize - offset);
    const request: Record<string, unknown> = {
      proof_type: proofType,
      offset,
      size: requestedSize,
    };
    if (index !== undefined) request.index = index;
    const response = (await deviceSession.call(
      'GetAuthenticityProofChunk',
      request
    )) as TrezorMessageResponse;
    if (response.type !== 'AuthenticityProofChunk') {
      throw createHwkError({
        code: HardwareErrorCode.UnknownError,
        message: `Expected AuthenticityProofChunk, received ${response.type}`,
      });
    }
    const chunk = response.message?.chunk;
    if (typeof chunk !== 'string' || chunk.length !== requestedSize * 2) {
      throw createHwkError({
        code: HardwareErrorCode.UnknownError,
        message: 'Trezor returned an invalid authenticity proof chunk',
      });
    }
    result += chunk;
    offset += requestedSize;
  }
  return result;
};

const readAuthenticityProofStream = async (
  deviceSession: TrezorDeviceSession,
  sizes: AuthenticityProofSizes
): Promise<Record<string, unknown>> => {
  const readCertificates = async (proofType: number, values: unknown): Promise<string[]> => {
    if (!Array.isArray(values)) {
      throw createHwkError({
        code: HardwareErrorCode.UnknownError,
        message: 'Trezor returned invalid authenticity certificate sizes',
      });
    }
    if (values.length > MAX_AUTHENTICITY_CERTIFICATE_COUNT) {
      throw createHwkError({
        code: HardwareErrorCode.UnknownError,
        message: `Trezor authenticity proof contains too many certificates: ${values.length}`,
      });
    }
    const certificates: string[] = [];
    for (let index = 0; index < values.length; index += 1) {
      certificates.push(
        await readAuthenticityProofPart({
          deviceSession,
          proofType,
          index,
          size: validateAuthenticityProofPartSize(values[index]),
        })
      );
    }
    return certificates;
  };
  const readSignature = async (proofType: number, size: unknown): Promise<string | undefined> => {
    if (size === undefined || size === null || size === 0) return undefined;
    return readAuthenticityProofPart({
      deviceSession,
      proofType,
      size: validateAuthenticityProofPartSize(size),
    });
  };

  try {
    // Sequential reads are required: the firmware stream permits one outstanding
    // chunk request at a time.
    const optigaCertificates = await readCertificates(0, sizes.optiga_certificates ?? []);
    const optigaSignature = await readSignature(0, sizes.optiga_signature);
    const tropicCertificates = await readCertificates(1, sizes.tropic_certificates ?? []);
    const tropicSignature = await readSignature(1, sizes.tropic_signature);
    const mcuCertificates = await readCertificates(2, sizes.mcu_certificates ?? []);
    const mcuSignature = await readSignature(2, sizes.mcu_signature);

    return {
      optiga_certificates: optigaCertificates,
      optiga_signature: optigaSignature,
      tropic_certificates: tropicCertificates,
      tropic_signature: tropicSignature,
      mcu_certificates: mcuCertificates,
      mcu_signature: mcuSignature,
    };
  } finally {
    // Firmware keeps the proof stream open until this empty request. Always
    // release it, including malformed/host-aborted responses.
    await deviceSession.call('GetAuthenticityProofChunk', { offset: 0, size: 0 });
  }
};

export abstract class TrezorConnectorBase implements IConnector {
  readonly connectionType: ConnectionType;

  private readonly chunkSize: number;

  protected readonly thp?: TrezorThpSessionOptions;

  protected readonly closeOnLinkFailure?: boolean;

  // Single owned array — passed by reference into every TrezorThpSession via
  // `createThpOptions`. Both host updates and authoritative device updates
  // replace its contents in-place so the next handshake sees fresh credentials
  // without a connector rebuild.
  private readonly knownCredentials: TrezorThpCredentials[] = [];

  private readonly deviceSessionFactory: NonNullable<
    TrezorConnectorBaseOptions['deviceSessionFactory']
  >;

  private readonly eventHandlers = new Map<
    ConnectorEventType,
    Set<EventHandler<ConnectorEventType>>
  >();

  private readonly uiRequests = new UiRequestRegistry();

  private readonly devices = new Map<string, ConnectorDevice>();

  private readonly sessions = new Map<string, TrezorSession>();

  private readonly closingTransports = new Map<string, Promise<void>>();

  private readonly pendingBleConnects = new Set<{
    connectId: string;
    cancelUi: (reason?: Error) => void;
    close?: () => Promise<void>;
  }>();

  private nextFeaturesSnapshotId = 0;

  protected constructor(options: TrezorConnectorBaseOptions = {}) {
    this.connectionType = options.connectionType ?? 'usb';
    this.chunkSize = options.chunkSize ?? 64;
    this.thp = options.thp;
    if (options.thp?.knownCredentials?.length) {
      this.knownCredentials.push(...options.thp.knownCredentials);
    }
    this.deviceSessionFactory =
      options.deviceSessionFactory ??
      (params =>
        new TrezorDeviceSession({
          transport: params.transport,
          connectionType: params.connectionType,
          chunkSize: params.chunkSize,
          thp: params.thp,
        }));
  }

  /**
   * Replace the in-memory THP pairing credential list. Caller (host) reads
   * persisted credentials from storage and pushes them in here before the
   * first connect; the device sees them via `ThpHandshakeInitRequest` and
   * routes through the autoconnect path instead of CodeEntry.
   *
   * Empty list = "no credentials known" = fresh pairing on next connect.
   * The internal array is reused so any in-flight TrezorThpSession picks up
   * the change too — we mutate, not replace.
   */
  setKnownCredentials(credentials: TrezorThpCredentials[]): void {
    this.knownCredentials.length = 0;
    if (credentials?.length) {
      this.knownCredentials.push(...credentials);
    }
  }

  protected abstract enumerateDevices(): Promise<ConnectorDevice[]>;

  protected abstract createByteTransport(
    device: ConnectorDevice,
    signal?: AbortSignal
  ): Promise<TrezorConnectorByteTransport>;

  protected resolveUnlistedDevice(_deviceId: string): ConnectorDevice | undefined {
    return undefined;
  }

  async searchDevices(): Promise<ConnectorDevice[]> {
    const devices = await this.enumerateDevices();
    this.devices.clear();
    for (const device of devices) {
      this.devices.set(device.connectId, device);
    }
    return devices;
  }

  async connect(deviceId?: string, options?: ConnectorConnectOptions): Promise<ConnectorSession> {
    const signal = options?.signal;
    throwIfAborted(signal);
    this.log('info', 'connector.connect.start', { deviceId });
    const device = await this.resolveDevice(deviceId);
    this.log('info', 'connector.connect.deviceResolved', {
      connectId: device.connectId,
      deviceId: device.deviceId,
      name: device.name,
      model: device.model,
    });
    const uiOperationId = this.uiRequests.createRequestId();
    const cancelUi = (reason?: Error) =>
      this.uiRequests.cancel(undefined, undefined, uiOperationId, reason);
    const attempt = { connectId: device.connectId, cancelUi } as {
      connectId: string;
      cancelUi: (reason?: Error) => void;
      close?: () => Promise<void>;
    };
    if (this.closeOnLinkFailure) this.pendingBleConnects.add(attempt);
    let claimedLink = false;
    // An aborted/superseded connect that never claimed ownership must not close a live link.
    const ownsLink = () =>
      !this.closeOnLinkFailure ||
      (this.pendingBleConnects.has(attempt) &&
        (claimedLink || !this.sessions.has(device.connectId)));
    const assertCurrent = () => {
      throwIfAborted(signal);
      if (this.closeOnLinkFailure && !this.pendingBleConnects.has(attempt)) {
        throw createHwkError({
          code: HardwareErrorCode.DeviceDisconnected,
          message: 'Trezor connection was replaced during initialization',
        });
      }
    };
    let transport: TrezorConnectorByteTransport;
    try {
      this.log('info', 'connector.connect.transport.start', { connectId: device.connectId });
      assertCurrent();
      const pendingClose = this.closingTransports.get(device.connectId);
      if (pendingClose) {
        await pendingClose;
        assertCurrent();
      }
      transport = await this.createByteTransport(device, signal);
      this.log('info', 'connector.connect.transport.done', { connectId: device.connectId });
    } catch (error) {
      this.pendingBleConnects.delete(attempt);
      this.log('error', 'connector.connect.transport.error', {
        connectId: device.connectId,
        error: errorToLog(error),
      });
      throw error;
    }
    let deviceSession: TrezorDeviceSession;
    let features: Record<string, unknown>;
    let initDisconnectError: Error | undefined;
    let unsubscribeInitDisconnect: (() => void) | undefined;
    const onSignalAbort = () => cancelUi();
    const sessionRef: { current?: TrezorSession } = {};
    const ui: { operationId?: string; assertCurrent?: () => void } = {
      operationId: uiOperationId,
      assertCurrent: this.closeOnLinkFailure ? assertCurrent : undefined,
    };
    try {
      assertCurrent();
      claimedLink = true;
      attempt.close = transport.close ? () => transport.close!() : undefined;
      for (const older of this.pendingBleConnects) {
        if (older === attempt) break;
        if (older.connectId === device.connectId) {
          this.pendingBleConnects.delete(older);
          older.cancelUi();
        }
      }
      if (this.closeOnLinkFailure) {
        const previous = this.sessions.get(device.connectId);
        if (previous)
          this.retireSession(previous, disconnectError('Trezor connection was replaced'));
      }
      signal?.addEventListener('abort', onSignalAbort, { once: true });
      if (this.closeOnLinkFailure) {
        unsubscribeInitDisconnect = transport.onDisconnect?.(() => {
          initDisconnectError = createHwkError({
            code: HardwareErrorCode.DeviceDisconnected,
            message: 'Trezor BLE device disconnected during initialization',
          });
          cancelUi();
        });
      }
      const rawRead = transport.read.bind(transport);
      const rawWrite = transport.write.bind(transport);
      transport.read = readSignal => {
        if (sessionRef.current?.deviceSession.isThp) sessionRef.current.thpExchangeActive = true;
        return withSessionSignal(sessionRef.current?.abortController.signal, readSignal, rawRead);
      };
      transport.write = (chunk, writeSignal) => {
        if (sessionRef.current?.deviceSession.isThp) sessionRef.current.thpExchangeActive = true;
        return withSessionSignal(sessionRef.current?.abortController.signal, writeSignal, s =>
          rawWrite(chunk, s)
        );
      };
      deviceSession = this.deviceSessionFactory({
        transport,
        connectionType: this.connectionType,
        chunkSize: this.chunkSize,
        thp: this.createThpOptions(device, ui),
      });
      this.log('info', 'connector.connect.sessionInitialize.start', {
        connectId: device.connectId,
      });
      if (transport.initializeSession) {
        options?.onAbortableConnect?.();
        features = await transport.initializeSession(deviceSession);
      } else {
        features = await deviceSession.initialize();
      }
      assertCurrent();
      rejectKnownNonTrezorDevice(features);
      if (options?.trezorExpectedDeviceId) {
        assertTrezorDeviceIdentity(options.trezorExpectedDeviceId, features.device_id);
      }
      this.log('info', 'connector.connect.sessionInitialize.done', {
        connectId: device.connectId,
        featureKeys: Object.keys(features),
      });
    } catch (error) {
      this.log('error', 'connector.connect.sessionInitialize.error', {
        connectId: device.connectId,
        error: errorToLog(error),
      });
      // The transport can own a link before there is a session to disconnect.
      if (
        ownsLink() &&
        (this.closeOnLinkFailure || transport.initializeSession || options?.trezorExpectedDeviceId)
      ) {
        await transport.close?.().catch(() => undefined);
      }
      throwIfAborted(signal);
      if (initDisconnectError && isUiCancelledError(error)) {
        throw initDisconnectError;
      }
      throw error;
    } finally {
      unsubscribeInitDisconnect?.();
      ui.assertCurrent = undefined;
      this.pendingBleConnects.delete(attempt);
      signal?.removeEventListener('abort', onSignalAbort);
    }
    const sessionId = device.connectId;
    const previousSession = this.sessions.get(sessionId);
    if (previousSession) {
      this.retireSession(previousSession, disconnectError('Trezor connection was replaced'));
    }
    const session: TrezorSession = {
      sessionId,
      device,
      transport,
      deviceSession,
      features,
      cancelUi,
      abortController: new AbortController(),
    };
    sessionRef.current = session;
    this.sessions.set(sessionId, session);

    session.unsubscribeDisconnect = transport.onDisconnect?.(() => {
      if (this.sessions.get(sessionId) !== session) return;
      this.retireSession(
        session,
        disconnectError(`Trezor device disconnected: ${device.connectId}`)
      );
      this.emit('device-disconnect', { connectId: device.connectId });
    });

    // Promote a small typed surface (deviceId/model/firmwareVersion/label)
    // and stash the FULL Features blob + the discovery descriptor in `raw`
    // so the app layer can see every field the device returned without
    // round-tripping through a new SDK release each time a field gets used.
    const connectorSession = {
      sessionId,
      deviceInfo: {
        vendor: 'trezor' as const,
        connectId: device.connectId,
        deviceId: readString(features, 'device_id') ?? '',
        model:
          readString(features, 'internal_model') ??
          readString(features, 'model') ??
          device.model ??
          'unknown',
        firmwareVersion: buildFirmwareVersion(features),
        label: readString(features, 'label') ?? device.name,
        connectionType: this.connectionType,
        serialNumber: device.serialNumber,
        capabilities: device.capabilities,
        raw: {
          features,
          discoveryRaw: device.raw,
        },
      },
    };
    this.emit('device-connect', { device: connectorSessionToDevice(connectorSession) });
    if (!options?.trezorExpectedDeviceId) this.emitSupportFeatures(session);
    const connectFeaturesLog = {
      connectId: device.connectId,
      protocol: deviceSession.isThp ? 'thp' : 'v1',
      connectionType: this.connectionType,
      featuresDeviceId: readString(features, 'device_id'),
      model: readString(features, 'model') ?? device.model ?? 'unknown',
      firmwareVersion: buildFirmwareVersion(features),
      capabilities: summarizeCapabilities(features.capabilities),
      hasCapabilityTron: hasDeviceCapability(features.capabilities, DEVICE_CAPABILITY.Tron),
    };
    this.log('info', 'connector.connect.features', connectFeaturesLog);
    this.log('info', 'connector.connect.done', { sessionId });
    return connectorSession;
  }

  private retireSession(session: TrezorSession, reason: Error): void {
    session.unsubscribeDisconnect?.();
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
    session.cancelUi?.(reason);
    abortWithReason(session.abortController, reason);
  }

  private closeTransport(session: TrezorSession): Promise<void> {
    const closing = Promise.resolve(session.transport.close?.()).catch(() => undefined);
    this.closingTransports.set(session.sessionId, closing);
    return closing.finally(() => {
      if (this.closingTransports.get(session.sessionId) === closing) {
        this.closingTransports.delete(session.sessionId);
      }
    });
  }

  private async closeSession(session: TrezorSession): Promise<void> {
    this.retireSession(
      session,
      disconnectError(`Trezor device disconnected: ${session.device.connectId}`)
    );
    await session.transport.close?.();
  }

  async disconnect(sessionId: string): Promise<void> {
    for (const pending of [...this.pendingBleConnects]) {
      if (pending.connectId === sessionId) {
        this.pendingBleConnects.delete(pending);
        pending.cancelUi();
      }
    }
    const session = this.sessions.get(sessionId);
    if (!session) return;

    await this.closeSession(session);
    if (!this.sessions.has(sessionId)) {
      this.emit('device-disconnect', { connectId: session.device.connectId });
    }
  }

  async call(sessionId: string, method: string, params: unknown): Promise<ConnectorCallResult> {
    const startedAt = Date.now();
    const callSession = this.sessions.get(sessionId);
    try {
      const payload = await this.dispatchCall(sessionId, method, params);
      if (callSession) callSession.thpExchangeActive = false;
      const session = this.sessions.get(sessionId);
      if (session && method !== '__readFeatures' && method !== '__acceptFeatures') {
        this.emitSupportFeatures(session);
      }
      this.log('info', 'connector.call.done', {
        sessionId,
        method,
        durationMs: Date.now() - startedAt,
        payloadKeys:
          payload && typeof payload === 'object'
            ? Object.keys(payload as Record<string, unknown>)
            : [],
      });
      return { success: true, payload };
    } catch (error) {
      if (callSession && error instanceof TrezorFailureError) {
        callSession.thpExchangeActive = false;
      }
      this.log('warn', 'connector.call.error', {
        sessionId,
        method,
        durationMs: Date.now() - startedAt,
        error: errorToLog(error),
      });
      const serialized = serializeConnectorError(error);
      // The device session marks a refused Bluetooth link with a string code, which serialization
      // drops; keep it as the public code, as a refusal at connect already reports.
      if ((error as { code?: unknown } | null)?.code === 'ThpPairingFailed') {
        serialized.code = HardwareErrorCode.ThpPairingFailed;
      } else if ((error as { code?: unknown } | null)?.code === 'ThpAckTimeout') {
        serialized.code = HardwareErrorCode.OperationTimeout;
        serialized.params = { ...serialized.params, origin: 'transport' };
      }
      // A stale Features snapshot is a local rejection, not a lost link.
      if (
        this.closeOnLinkFailure &&
        method !== '__acceptFeatures' &&
        callSession &&
        this.sessions.get(sessionId) === callSession &&
        (serialized.code === HardwareErrorCode.DeviceDisconnected ||
          serialized.code === HardwareErrorCode.TransportError ||
          (serialized.code === HardwareErrorCode.OperationTimeout &&
            serialized.params?.origin === 'transport'))
      ) {
        // Emitting disconnect here would abort the caller before it receives the error.
        await this.closeSession(callSession).catch(() => undefined);
      }
      return { success: false, error: serialized };
    }
  }

  private async dispatchCall(sessionId: string, method: string, params: unknown): Promise<unknown> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw createHwkError({
        code:
          method === '__acceptFeatures'
            ? HardwareErrorCode.DeviceDisconnected
            : HardwareErrorCode.DeviceNotFound,
        message: `Trezor session not found: ${sessionId}`,
      });
    }

    this.checkDeviceCapabilities(method, session);

    const ctx = { deviceSession: session.deviceSession };
    switch (method) {
      case '__readFeatures': {
        const { expectedDeviceId, refresh } = params as {
          expectedDeviceId: string;
          refresh: boolean;
        };
        session.pendingFeatures = undefined;
        let features = getSessionFeatures(session);
        if (refresh) {
          const previousFeatures = session.deviceSession.features;
          try {
            const response = await session.deviceSession.call(
              'GetFeatures',
              {},
              {
                cacheFeatures: false,
              }
            );
            features = getTrezorResponseMessage(response);
          } finally {
            // A custom session factory may update its snapshot during the read.
            if (session.deviceSession.features !== previousFeatures) {
              session.unverifiedFeatures = session.deviceSession.features;
            }
          }
        }
        if (this.sessions.get(sessionId) !== session) {
          throw createHwkError({
            code: HardwareErrorCode.DeviceDisconnected,
            message: 'Trezor device disconnected',
          });
        }
        assertTrezorDeviceIdentity(expectedDeviceId, features.device_id);
        const id = ++this.nextFeaturesSnapshotId;
        session.pendingFeatures = { id, features };
        return { id, features };
      }
      case '__acceptFeatures': {
        // The adapter has received and accepted the live read. Until now it
        // could have been cancelled on the other side of a hardware bridge.
        const snapshot = session.pendingFeatures;
        if (!snapshot || snapshot.id !== params) {
          throw createHwkError({
            code: HardwareErrorCode.DeviceDisconnected,
            message: 'Trezor features session ended',
          });
        }
        session.pendingFeatures = undefined;
        session.features = snapshot.features;
        session.deviceSession.cacheFeatures?.(snapshot.features);
        const source = session.deviceSession.features;
        session.unverifiedFeatures = source === snapshot.features ? undefined : source;
        this.emitSupportFeatures(session);
        return snapshot.features;
      }
      case 'getFeatures': {
        const p = (params ?? {}) as { refresh?: boolean };
        if (p.refresh) {
          // Force a FRESH device read (updates currentFeatures). A LOCKED device
          // reports unreliable fields (notably passphrase_protection); the host
          // calls this AFTER an unlock so the features are trustworthy. The
          // cached `deviceSession.features` (default) can be stale/locked.
          const response = await session.deviceSession.call('GetFeatures', {});
          session.features = getTrezorResponseMessage(response);
          return session.features;
        }
        const features = getSessionFeatures(session);
        session.features = features;
        return features;
      }
      case 'deviceSettings': {
        const result = await session.deviceSession.call(
          'ApplySettings',
          (params ?? {}) as Record<string, unknown>
        );
        const featuresResponse = await session.deviceSession.call('GetFeatures', {});
        session.features = getTrezorResponseMessage(featuresResponse);
        return getTrezorResponseMessage(result);
      }
      case 'setBrightness': {
        const result = await session.deviceSession.call(
          'SetBrightness',
          (params ?? {}) as Record<string, unknown>
        );
        await session.deviceSession
          .call('GetFeatures', {})
          .then(response => {
            session.features = getTrezorResponseMessage(response);
          })
          .catch(() => undefined);
        return getTrezorResponseMessage(result);
      }
      case 'changePin':
        return getTrezorResponseMessage(
          await session.deviceSession.call('ChangePin', (params ?? {}) as Record<string, unknown>)
        );
      case 'wipeDevice':
        return getTrezorResponseMessage(await session.deviceSession.call('WipeDevice', {}));
      case 'authenticateDevice': {
        // Current Safe 7 firmware streams the larger Optiga + Tropic + MCU/ML-DSA
        // proof. Older secure-element models return AuthenticityProof directly.
        const p = (params ?? {}) as { challenge: string };
        const response = (await session.deviceSession.call('AuthenticateDevice', {
          challenge: p.challenge,
          stream: true,
        })) as TrezorMessageResponse;
        if (response.type === 'AuthenticityProof') {
          return getTrezorResponseMessage(response);
        }
        if (response.type !== 'AuthenticityProofSizes') {
          throw createHwkError({
            code: HardwareErrorCode.UnknownError,
            message: `Expected Trezor authenticity proof, received ${response.type}`,
          });
        }
        return readAuthenticityProofStream(
          session.deviceSession,
          response.message as AuthenticityProofSizes
        );
      }
      // --- THP application-session control (Trezor-specific, driven by the
      // adapter to align the active passphrase session before a chain call).
      // The connector deals only in session ids; wallet identity belongs to the
      // adapter's per-call verification.
      case '__thpCreateSession': {
        const p = (params ?? {}) as TrezorCreateSessionParams;
        const passphraseMode = normalizePassphraseMode(p.passphraseMode);
        if (!session.deviceSession.isThp) {
          await session.deviceSession.createV1AppSession({ passphraseMode });
          return { protocol: 'v1' as const, thpSessionId: null };
        }
        const thpSessionId = await session.deviceSession.createThpAppSession({
          deriveCardano: p.deriveCardano,
          passphraseMode,
        });
        return { protocol: 'thp' as const, thpSessionId };
      }
      case '__thpSelectSession': {
        if (!session.deviceSession.isThp) {
          return { protocol: 'v1' as const, thpSessionId: null };
        }
        const p = (params ?? {}) as { thpSessionId?: string };
        if (!p.thpSessionId) {
          throw createHwkError({
            code: HardwareErrorCode.InvalidParams,
            message: '__thpSelectSession requires a thpSessionId',
          });
        }
        session.deviceSession.selectThpAppSession(p.thpSessionId);
        return { protocol: 'thp' as const, thpSessionId: p.thpSessionId };
      }
      case '__thpActiveSession':
        return {
          protocol: session.deviceSession.isThp ? ('thp' as const) : ('v1' as const),
          thpSessionId: session.deviceSession.getThpAppSessionId() ?? null,
        };
      case 'btcGetAddress':
        return btcGetAddress(ctx, params);
      case 'btcGetPublicKey':
        return btcGetPublicKey(ctx, params);
      case 'btcSignMessage':
        return btcSignMessage(ctx, params);
      case 'btcSignTransaction':
        return btcSignTransaction(ctx, params);
      case 'btcSignPsbt':
        return btcSignPsbt(ctx, params);
      case 'btcGetMasterFingerprint':
        return btcGetMasterFingerprint(ctx);
      case 'evmGetAddress':
        return evmGetAddress(ctx, params);
      case 'evmSignMessage':
        return evmSignMessage(ctx, params);
      case 'evmSignTransaction':
        return evmSignTransaction(ctx, params);
      case 'evmSignTypedData':
        return evmSignTypedData(ctx, params);
      case 'solGetAddress':
        return solGetAddress(ctx, params);
      case 'solSignTransaction':
        return solSignTransaction(ctx, params);
      case 'solSignMessage':
        return solSignMessage(ctx, params);
      case 'tronGetAddress':
        return tronGetAddress(ctx, params);
      case 'tronSignTransaction':
        return tronSignTransaction(ctx, params);
      case 'tronSignMessage':
        return tronSignMessage(ctx, params);
      default:
        throw createHwkError({
          code: HardwareErrorCode.MethodNotSupported,
          message: `TrezorConnector: method "${method}" is not implemented`,
        });
    }
  }

  private checkDeviceCapabilities(method: string, session: TrezorSession): void {
    const required = REQUIRED_DEVICE_CAPABILITIES[method];
    if (!required?.length) return;

    const features = getSessionFeatures(session);
    const { capabilities } = features;
    const hasAllRequired = required.every(capability =>
      hasDeviceCapability(capabilities, capability)
    );
    const checkPayload = {
      sessionId: session.sessionId,
      connectId: session.device.connectId,
      protocol: session.deviceSession.isThp ? 'thp' : 'v1',
      method,
      requiredCapabilities: required.map(capability => capability.name),
      capabilities: summarizeCapabilities(capabilities),
      hasAllRequired,
    };
    this.log(hasAllRequired ? 'info' : 'warn', 'capability.check', checkPayload);
    if (hasAllRequired) return;

    throw createHwkError({
      code: HardwareErrorCode.MethodNotSupported,
      message: `Trezor device is missing required capability for ${method}: ${required
        .map(capability => capability.name)
        .join(', ')}`,
      params: {
        method,
        requiredCapabilities: required.map(capability => capability.name),
        deviceCapabilities: summarizeCapabilities(capabilities),
      },
    });
  }

  protected hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async cancel(sessionId: string): Promise<void> {
    for (const pending of this.pendingBleConnects) {
      if (pending.connectId === sessionId) pending.cancelUi();
    }
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const cancelError = createHwkError({
      code: HardwareErrorCode.UserAborted,
      message: 'Trezor operation cancelled',
    });
    if (session.thpExchangeActive) {
      this.retireSession(session, cancelError);
      const closing = this.closeTransport(session);
      try {
        this.emit('device-disconnect', { connectId: session.device.connectId });
      } finally {
        await closing;
      }
      return;
    }
    session.cancelUi?.();
    const prev = session.abortController;
    session.abortController = new AbortController();
    abortWithReason(prev, cancelError);
  }

  uiResponse(_response: Parameters<IConnector['uiResponse']>[0]): void {
    if (_response.type === UI_RESPONSE.CANCEL) {
      this.uiRequests.cancel();
      return;
    }

    this.uiRequests.resolve(_response.type, _response.payload);
  }

  on<K extends ConnectorEventType>(event: K, handler: (data: ConnectorEventMap[K]) => void): void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler as EventHandler<ConnectorEventType>);
  }

  off<K extends ConnectorEventType>(event: K, handler: (data: ConnectorEventMap[K]) => void): void {
    this.eventHandlers.get(event)?.delete(handler as EventHandler<ConnectorEventType>);
  }

  reset(): void {
    const resetError = disconnectError('Trezor connector reset');
    for (const pending of this.pendingBleConnects) {
      pending.cancelUi(resetError);
      void pending.close?.().catch(() => undefined);
    }
    this.pendingBleConnects.clear();
    for (const session of [...this.sessions.values()]) {
      this.retireSession(session, resetError);
      void this.closeTransport(session);
    }
    this.sessions.clear();
    this.devices.clear();
    this.uiRequests.reset();
    this.eventHandlers.clear();
  }

  protected emit<K extends ConnectorEventType>(event: K, data: ConnectorEventMap[K]): void {
    for (const handler of this.eventHandlers.get(event) ?? []) {
      handler(data);
    }
  }

  private async resolveDevice(deviceId?: string): Promise<ConnectorDevice> {
    if (deviceId && this.devices.has(deviceId)) {
      return this.devices.get(deviceId)!;
    }

    if (deviceId) {
      const unlistedDevice = this.resolveUnlistedDevice(deviceId);
      if (unlistedDevice) {
        this.devices.set(unlistedDevice.connectId, unlistedDevice);
        return unlistedDevice;
      }
    }

    const devices = await this.searchDevices();
    const device = deviceId
      ? devices.find(d => d.connectId === deviceId || d.deviceId === deviceId)
      : devices[0];
    if (device) {
      return device;
    }

    if (!device) {
      throw createHwkError({
        code: HardwareErrorCode.DeviceNotFound,
        message: deviceId ? `Trezor device not found: ${deviceId}` : 'No Trezor device found',
      });
    }

    return device;
  }

  private createThpOptions(
    device: ConnectorDevice,
    ui?: { operationId?: string; assertCurrent?: () => void }
  ): TrezorThpSessionOptions | undefined {
    if (this.connectionType !== 'ble' && !this.thp) return this.thp;
    const waitOptions = ui?.operationId ? { operationId: ui.operationId } : undefined;

    return {
      ...this.thp,
      // Override caller's knownCredentials (if any) with our managed array.
      // The session reads .length and individual entries at handshake-time,
      // so mutating this array between sessions is sufficient — no rebuild.
      knownCredentials: this.knownCredentials,
      onPairingRequest: async payload => {
        ui?.assertCurrent?.();
        if (this.thp?.onPairingRequest) {
          return this.thp.onPairingRequest(payload);
        }

        // Register the waiter before emitting: a synchronous host reply would
        // otherwise find no waiter and hang pairing until the timeout.
        const pairingPromise = this.uiRequests.wait<
          Awaited<ReturnType<NonNullable<TrezorThpSessionOptions['onPairingRequest']>>>
        >(UI_REQUEST.REQUEST_TREZOR_THP_PAIRING, waitOptions);
        this.emit('ui-request', {
          type: UI_REQUEST.REQUEST_TREZOR_THP_PAIRING,
          payload: {
            connectId: device.connectId,
            availableMethods: payload.availableMethods,
            selectedMethod: payload.selectedMethod,
            nfcData: payload.nfcData,
          },
        });
        return pairingPromise;
      },
      onButtonRequest: async payload => {
        await this.thp?.onButtonRequest?.(payload);
        // Trezor ButtonRequest carries a precise `code` enum:
        //   ButtonRequest_PinEntry, ButtonRequest_PassphraseEntry,
        //   ButtonRequest_ConfirmOutput, ButtonRequest_SignTx, etc.
        // Hosts dispatch on that code directly. We do NOT also emit the
        // generic `confirm-on-device` ui-event here — that channel exists
        // for vendors (Ledger) whose protocol can't distinguish these cases.
        // Piping both events through would race the host's atom state and
        // overwrite the precise code-aware action with a generic one.
        this.emit('ui-request', {
          type: UI_REQUEST.REQUEST_BUTTON,
          payload: {
            connectId: device.connectId,
            ...payload,
          },
        });
      },
      onButtonRequestComplete: async payload => {
        await this.thp?.onButtonRequestComplete?.(payload);
        // A multi-step confirmation answers one button with the next one;
        // report completion only once the device leaves confirmation.
        if (payload.responseType === 'ButtonRequest') return;
        // Empty sessionId, the untargeted form: calls are serialized, so this
        // ends the one prompt on screen, and button prompts have no owner.
        this.emit('ui-event', {
          type: EConnectorInteraction.InteractionComplete,
          payload: { sessionId: '' },
        });
      },
      onPinMatrixRequest: async payload => {
        ui?.assertCurrent?.();
        if (this.thp?.onPinMatrixRequest) {
          return this.thp.onPinMatrixRequest(payload);
        }

        const pinPromise = this.uiRequests.wait<string>(UI_REQUEST.REQUEST_PIN, waitOptions);
        this.emit('ui-request', {
          type: UI_REQUEST.REQUEST_PIN,
          payload: {
            connectId: device.connectId,
            type: payload.type,
          },
        });
        return pinPromise;
      },
      onPassphraseRequest: async payload => {
        ui?.assertCurrent?.();
        if (this.thp?.onPassphraseRequest) {
          return this.thp.onPassphraseRequest(payload);
        }

        // Register the waiter BEFORE emitting. A host that answers
        // synchronously (e.g. auto-empty passphrase for the standard wallet)
        // calls uiResponse from inside emit(); if wait() hasn't registered yet
        // the resolve lands on no waiter and is lost, hanging the call forever.
        const passphrasePromise = this.uiRequests.wait<{
          value?: string;
          passphraseOnDevice?: boolean;
        }>(UI_REQUEST.REQUEST_PASSPHRASE, waitOptions);
        // Host replies via uiResponse({ type: RECEIVE_PASSPHRASE, payload:
        // { value, passphraseOnDevice } }). Map to the core's ack shape.
        this.emit('ui-request', {
          type: UI_REQUEST.REQUEST_PASSPHRASE,
          payload: {
            connectId: device.connectId,
            ...payload,
          },
        });
        const res = await passphrasePromise;
        return res?.passphraseOnDevice ? { on_device: true } : { passphrase: res?.value ?? '' };
      },
      onPairingCredentialsChanged: async payload => {
        // The shared list serves every device while core reports one device:
        // drop what the device rejected, then merge this device's credentials.
        const blob = (cred: TrezorThpCredentials) => (cred as { credential?: string }).credential;
        const rejected = new Set((payload.removed ?? []).map(blob));
        const merged = this.knownCredentials.filter(cred => !rejected.has(blob(cred)));
        for (const cred of payload.credentials) {
          if (blob(cred) && !merged.some(existing => blob(existing) === blob(cred))) {
            merged.push(cred);
          }
        }
        this.setKnownCredentials(merged);
        await this.thp?.onPairingCredentialsChanged?.(payload);
        this.emit('device-trezor-thp-credentials-changed', {
          connectId: device.connectId,
          deviceId: device.deviceId,
          credentials: payload.credentials,
          removed: payload.removed,
        });
      },
    };
  }

  private log(level: TrezorDebugLogLevel, event: string, data?: Record<string, unknown>) {
    const entry = filterTrezorDebugLogEntry({ level, scope: 'trezor-connector', event, data });
    if (!entry) return;

    try {
      this.thp?.logger?.(entry);
    } catch {
      // Debug logging must not affect connector behavior.
    }
  }

  private emitSupportFeatures(session: TrezorSession): void {
    const features = getSessionFeatures(session);
    session.features = features;
    this.emit(DEVICE.FEATURES, {
      device: {
        ...session.device,
        deviceId: readString(features, 'device_id') ?? session.device.deviceId,
        name: readString(features, 'label') ?? session.device.name,
        model:
          readString(features, 'internal_model') ??
          readString(features, 'model') ??
          session.device.model,
        features,
      },
    });
  }
}

function connectorSessionToDevice(session: ConnectorSession): ConnectorDevice {
  return {
    connectId: session.deviceInfo.connectId,
    deviceId: session.deviceInfo.deviceId,
    name: session.deviceInfo.label ?? 'Trezor',
    model: session.deviceInfo.model,
    serialNumber: session.deviceInfo.serialNumber,
    capabilities: session.deviceInfo.capabilities,
    raw: session.deviceInfo.raw,
  };
}

function rejectKnownNonTrezorDevice(features: Record<string, unknown>): void {
  if (!isKnownNonTargetHardwareVendor(features, 'trezor')) return;
  throw createHwkError({
    code: HardwareErrorCode.DeviceMismatch,
    message: 'Selected device is not a supported Trezor device.',
    params: {
      vendor: features.vendor,
      model: features.model,
      internalModel: features.internal_model,
      deviceId: features.device_id,
    },
  });
}

function buildFirmwareVersion(features: Record<string, unknown>): string {
  const major = readNumber(features, 'major_version');
  const minor = readNumber(features, 'minor_version');
  const patch = readNumber(features, 'patch_version');
  if (major === undefined || minor === undefined || patch === undefined) {
    return '';
  }
  return `${major}.${minor}.${patch}`;
}

function hasDeviceCapability(capabilities: unknown, required: RequiredDeviceCapability): boolean {
  if (!Array.isArray(capabilities)) return false;
  return capabilities.some(capability => {
    if (capability === required.name || capability === required.value) return true;
    return String(capability) === required.name || String(capability) === String(required.value);
  });
}

function summarizeCapabilities(capabilities: unknown): Array<string | number> {
  if (!Array.isArray(capabilities)) return [];
  return capabilities
    .filter(
      (capability): capability is string | number =>
        typeof capability === 'string' || typeof capability === 'number'
    )
    .map(capability =>
      capability === DEVICE_CAPABILITY.Tron.value ? DEVICE_CAPABILITY.Tron.name : capability
    );
}

function errorToLog(error: unknown) {
  if (error instanceof Error) {
    const extra: Record<string, unknown> = {};
    const maybeError = error as {
      code?: unknown;
      errorCode?: unknown;
      reason?: unknown;
      attErrorCode?: unknown;
    };
    if (maybeError.code !== undefined) extra.code = maybeError.code;
    if (maybeError.errorCode !== undefined) extra.errorCode = maybeError.errorCode;
    if (maybeError.reason !== undefined) extra.reason = maybeError.reason;
    if (maybeError.attErrorCode !== undefined) extra.attErrorCode = maybeError.attErrorCode;
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      ...extra,
    };
  }
  return String(error);
}

async function withSessionSignal<T>(
  sessionSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
  op: (signal?: AbortSignal) => Promise<T>
): Promise<T> {
  if (!sessionSignal) return op(callSignal);
  throwIfAborted(sessionSignal);
  if (!callSignal) return op(sessionSignal);
  const ac = new AbortController();
  const forward = () =>
    abortWithReason(ac, sessionSignal.aborted ? sessionSignal.reason : callSignal.reason);
  if (callSignal.aborted) forward();
  else {
    sessionSignal.addEventListener('abort', forward, { once: true });
    callSignal.addEventListener('abort', forward, { once: true });
  }
  return op(ac.signal).finally(() => {
    sessionSignal.removeEventListener('abort', forward);
    callSignal.removeEventListener('abort', forward);
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw (
    signal.reason ??
    createHwkError({
      code: HardwareErrorCode.UserAborted,
      message: 'User aborted operation',
    })
  );
}
