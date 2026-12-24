import {
  CHAIN_FINGERPRINT_PATHS,
  DEVICE,
  DEVICE_CONNECT_RETRY_DELAY_MS,
  DeviceJobQueue,
  EConnectorInteraction,
  HardwareErrorCode,
  OperationRegistry,
  SDK,
  TypedEventEmitter,
  UI_REQUEST,
  UI_REQUEST_PREEMPTED_TAG,
  UiRequestRegistry,
  abortWithReason,
  canReplayHardwareMethodAfterTransportFailure,
  createHwkError,
  deriveDeviceFingerprint,
  emitDeviceBindingStatus,
  failure,
  isHardwareOperationId,
  isHwkRecoveryHint,
  operationMayHaveCompletedParams,
  pickConnectionContext,
  rehydrateConnectorError,
  requestBleDeviceSelection,
  requestSaveDeviceBinding,
  success,
  toPhysicalDeviceSearchTarget,
} from '@onekeyfe/hwk-adapter-core';

import {
  ERROR_TAG,
  isAppNotInstalledError,
  isConnectionLevelError,
  isDeviceDisconnectedError,
  isDeviceLockedError,
  isDeviceNotAdvertisingError,
  isStuckAppStateError,
  isTimeoutError,
  ledgerFailure,
  mapLedgerError,
} from '../errors';
import { LEDGER_DEFAULT_QUEUE_KEY, ledgerQueueKey } from '../utils/queueKey';
import { createAllNetworkGetAddress } from './methods/allNetworkGetAddress';
import { isLedgerBleConnectionType } from '../utils/ledgerDmkTransport';
import { debugError, debugLog } from '../utils/debugLog';
import { summarizeForLog } from '../utils/logSummary';

import type { LedgerInstallAppContext } from './methods/allNetworkGetAddress';
import type { AppMetadata, FirmwareVersion, LedgerDeviceInfo } from '../device-apps/DeviceApps';
import type {
  BindBleDeviceParams,
  BtcAddress,
  BtcGetAddressParams,
  BtcGetPublicKeyParams,
  BtcPublicKey,
  BtcSignMsgParams,
  BtcSignPsbtParams,
  BtcSignTxParams,
  BtcSignature,
  BtcSignedPsbt,
  BtcSignedTx,
  ChainForFingerprint,
  ConnectionType,
  ConnectorCallResult,
  ConnectorDevice,
  ConnectorUiEvent,
  DeviceAuthenticityParams,
  DeviceAuthenticityResult,
  DeviceEventListener,
  DeviceInfo,
  DevicePermissionResponse,
  DeviceSearchTarget,
  EvmAddress,
  EvmGetAddressParams,
  EvmSignMsgParams,
  EvmSignTxLedgerParams,
  EvmSignTypedDataParams,
  EvmSignature,
  EvmSignedTx,
  HardwareConnectionTransport,
  HardwareEvent,
  HardwareEventMap,
  HardwareTransportPolicy,
  HwkError,
  ICommonCallParams,
  IConnector,
  IHardwareCallParams,
  IHardwareCommonCallParams,
  IHardwareConnectionContext,
  IHardwareWallet,
  NullableCallArg,
  Response,
  SearchDevicesOptions,
  SolAddress,
  SolGetAddressParams,
  SolSignMsgParams,
  SolSignTxParams,
  SolSignature,
  SolSignedTx,
  TransportType,
  TronAddress,
  TronGetAddressParams,
  TronSignMsgParams,
  TronSignTxParams,
  TronSignature,
  TronSignedTx,
  UiResponseEvent,
  WalletIdentity,
  ZcashFullViewingKey,
  ZcashGetFullViewingKeyParams,
  ZcashGetShieldedAddressParams,
  ZcashShieldedAddress,
} from '@onekeyfe/hwk-adapter-core';

type LedgerConnectionAttempt = ICommonCallParams & {
  allowBleSelection?: boolean;
  usbFallbackConnectId?: string;
  bindingReason?: 'manual-rebind';
  bindingSessionId?: string;
  selectedConnection?: { connectId: string; requestId: string };
  bindingSaved?: boolean;
  /** The caller checks the wallet first, so a BLE pick waits in `pendingBinding`. */
  deferBindingSave?: boolean;
  pendingBinding?: { connectId: string; requestId: string };
  /** App management may use a Ledger already on USB in place of a named endpoint. */
  takesPluggedUsb?: boolean;
};

/**
 * Result of `_verifyDeviceFingerprint`.
 *
 * On mismatch carries both the stored (expected) fingerprint and the
 * live (actual) one derived from the physically connected device.
 * Callers turn this into a `DeviceMismatch` failure via `formatDeviceMismatchError`.
 */
type IFingerprintVerifyResult =
  | { success: true }
  | { success: false; expected: string; actual: string };

type ConnectorCallFingerprint = {
  chain: ChainForFingerprint;
  deviceId: string;
  skipFingerprint: boolean;
};

type LedgerCallParams<T> = NullableCallArg<IHardwareCallParams<T>>;

type LedgerCommonParams = NullableCallArg<IHardwareCommonCallParams>;

// Fingerprints are deterministic 16-char hashes of fixed testnet paths,
// not secrets — safe to log.
function formatDeviceMismatchError(expected: string, actual: string): string {
  return `Wrong device: expected ${expected}, got ${actual}`;
}

/** The session is gone: disconnect, not advertising, timeout, or a connection-level tag. */
function isLostConnectionError(err: unknown): boolean {
  return (
    isDeviceDisconnectedError(err) ||
    isDeviceNotAdvertisingError(err) ||
    isTimeoutError(err) ||
    isConnectionLevelError(err)
  );
}

/**
 * Ledger Bitcoin App constant `MAX_BIP44_ACCOUNT_RECOMMENDED`. Account index >=
 * this triggers `SW_NOT_SUPPORTED (0x6a82)` unless the call sets
 * `display=true`. See app-bitcoin-new src/handler/get_extended_pubkey.c.
 */
const BTC_HIGH_INDEX_THRESHOLD = 100;

/**
 * App management works on the device OS, never on a wallet: when its named endpoint is not
 * connected, it may use a Ledger already plugged in over USB (a BLE picker still never swaps one in).
 */
const APP_MANAGEMENT_METHODS = new Set([
  'installApp',
  'listInstalledApps',
  'listInstalledNames',
  'listAvailableApps',
]);

function btcAccountIndexFromPath(path: string): number | null {
  const segments = path.replace(/^m\//, '').split('/');
  if (segments.length < 3) return null;
  const accountSeg = segments[2].replace(/['h]$/i, '');
  const accountIndex = parseInt(accountSeg, 10);
  return Number.isFinite(accountIndex) ? accountIndex : null;
}

export class LedgerAdapter implements IHardwareWallet {
  readonly vendor = 'ledger' as const;

  // Cancel frees the DMK action and its intent-queue slot, but cannot retract a
  // confirmation screen the device is already showing.
  readonly cancelCapability = 'stops-waiting' as const;

  private readonly connector: IConnector;

  private readonly emitter = new TypedEventEmitter<HardwareEventMap>();

  private readonly _operations = new OperationRegistry({
    vendor: 'ledger',
    onEnded: (operation, reason) => {
      debugLog('[LedgerAdapter] operation ended', { operationId: operation.operationId, reason });
      this._discardPendingBinding(this._pendingOperationBindings.get(operation.operationId));
      this._pendingOperationBindings.delete(operation.operationId);
      this.emitter.emit(SDK.OPERATION_ENDED, {
        type: SDK.OPERATION_ENDED,
        payload: { operationId: operation.operationId, reason },
      });
      if (reason === 'timeout' && !this._bareCallMayUseConnection(operation)) {
        void this._releaseOperationConnection(operation);
      }
    },
  });

  private _discoveredDevices = new Map<string, DeviceInfo>();

  private _sessions = new Map<string, string>();

  // An operation's BLE pick is saved by its first call that gets past the wallet check.
  private readonly _pendingOperationBindings = new Map<string, LedgerConnectionAttempt>();

  // A one-shot call's unchecked BLE pick, by connectId. It outlives the call only
  // through an unlock retry; any other failure drops it with its session.
  private readonly _pendingPickBindings = new Map<string, LedgerConnectionAttempt>();

  // Transport each session was opened on, by sessionId. The adapter-wide
  // `_activeConnectionType` moves with every discovery and can go stale.
  private readonly _sessionTransports = new Map<string, HardwareConnectionTransport>();

  private readonly _selectedBleReconnectTargets = new Map<
    string,
    { connectId: string; chain: ChainForFingerprint; fingerprint: string }
  >();

  private readonly _uiRegistry = new UiRequestRegistry();

  // BTC App rejects account index >= 100 unless display=true. Cached per
  // adapter instance: first 100+ path asks the user once via UI request,
  // subsequent 100+ paths in the same session auto-promote silently.
  // The Ledger device itself still requires a per-call confirmation — that's
  // the Ledger app's safety boundary, not ours to bypass.
  private _btcHighIndexConfirmedThisSession = false;

  // One device job at a time; every enqueue passes rejectIfBusy, so a second job fails as busy.
  private readonly _jobQueue: DeviceJobQueue;

  // The serial job's input key can name a different endpoint than its resolved session.
  private _activeJobConnection?: { connectId: string; transport?: HardwareConnectionTransport };

  // Runtime relay configuration mutates connector-wide DMK state. Serialize
  // the complete configure → genuine check → clear lifecycle so concurrent
  // callers cannot reset or overwrite each other's one-shot relay.
  private _deviceAuthenticityQueueTail: Promise<void> = Promise.resolve();

  // Shared across concurrent callers — only `cancel()` aborts.
  private _doConnectAbortController: AbortController | null = null;

  // Connect id handed to the connector and not yet answered; cancel() forwards
  // it so a BLE connect stuck in the main process can be abandoned there.
  private _connectingConnectId: string | undefined;

  // Default for commonParams.autoInstallApp when a call doesn't specify it,
  // so the host can opt the whole adapter in once instead of per call.
  private readonly _defaultAutoInstallApp: boolean;

  private readonly _unsettledConnectorOperations = new Map<string, number>();

  private readonly _connectorIdleWaiters = new Set<() => void>();

  private _resetPromise: Promise<void> | null = null;

  private _stateGeneration = 0;

  private _connectorTeardownTail: Promise<void> = Promise.resolve();

  private _pendingConnectorTeardowns = 0;

  private readonly _closingSessions = new Map<
    string,
    { transport: HardwareConnectionTransport; closed: Promise<void> }
  >();

  private readonly _isTransportAllowed: HardwareTransportPolicy;

  private _activeConnectionType: HardwareConnectionTransport | undefined;

  private _bindingSelectionRequestId: string | undefined;

  private _discardPendingBinding(
    owner: LedgerConnectionAttempt | undefined,
    status: 'failed' | 'cancelled' = 'cancelled'
  ): void {
    const pending = owner?.pendingBinding;
    if (!owner || !pending) return;
    owner.pendingBinding = undefined;
    if (pending.requestId === this._bindingSelectionRequestId) this._finishBleBinding(status);
  }

  private _finishBleBinding(status: 'failed' | 'cancelled'): void {
    const selectionRequestId = this._bindingSelectionRequestId;
    this._bindingSelectionRequestId = undefined;
    if (selectionRequestId) emitDeviceBindingStatus(this.emitter, selectionRequestId, status);
  }

  private _isBleConnection(): boolean {
    return (
      this._isTransportAllowed('ble') &&
      isLedgerBleConnectionType(this._activeConnectionType ?? this.connector.connectionType)
    );
  }

  constructor(
    connector: IConnector,
    options?: { autoInstallApp?: boolean; isTransportAllowed?: HardwareTransportPolicy }
  ) {
    this._isTransportAllowed = options?.isTransportAllowed ?? (() => true);
    this.connector = connector;
    this._defaultAutoInstallApp = options?.autoInstallApp ?? false;
    this._jobQueue = new DeviceJobQueue();
    this.registerEventListeners();
  }

  // Transport
  get activeTransport(): TransportType | null {
    return this._isBleConnection() ? 'ble' : 'hid';
  }

  getAvailableTransports(): TransportType[] {
    if (this.connector.availableTransports) {
      return this.connector.availableTransports
        .filter(transport => transport === 'qr' || this._isTransportAllowed(transport))
        .map(transport => (transport === 'ble' ? 'ble' : 'hid'));
    }
    const transport = this.connector.connectionType;
    if (transport !== 'qr' && !this._isTransportAllowed(transport)) return [];
    const { activeTransport } = this;
    return activeTransport ? [activeTransport] : [];
  }

  // Connector is bound at construction; switching requires a new adapter.
  switchTransport(_type: TransportType): Promise<void> {
    return Promise.resolve();
  }

  // Lifecycle
  init(_config?: unknown): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Clear cached device/session state without tearing down the adapter.
   * Call before retrying after errors or when the device state may be stale.
   * The next operation will re-discover and re-connect automatically.
   */
  resetState(): void {
    void this._resetStateAndDisconnectSessions();
  }

  private _resetStateAndDisconnectSessions(): Promise<void> {
    if (this._resetPromise) return this._resetPromise;

    const sessionIds = new Set(this._sessions.values());
    this._stateGeneration += 1;
    this._finishBleBinding('cancelled');
    this._operations.endAll('runtime-reset');
    this._doConnectAbortController?.abort();
    this._discoveredDevices.clear();
    this._sessions.clear();
    this._sessionTransports.clear();
    this._activeConnectionType = undefined;
    this._pendingOperationBindings.clear();
    this._pendingPickBindings.clear();
    this._selectedBleReconnectTargets.clear();
    this._connectingPromise = null;
    this._doConnectAbortController = null;
    this._uiRegistry.reset();
    this._jobQueue.clear();
    this._btcHighIndexConfirmedThisSession = false;

    const resetPromise = this._runConnectorTeardown(async () => {
      for (const sessionId of sessionIds) {
        await this.connector.disconnect(sessionId).catch(() => undefined);
      }
    });
    this._resetPromise = resetPromise;
    return resetPromise.finally(() => {
      if (this._resetPromise === resetPromise) {
        this._resetPromise = null;
      }
    });
  }

  async disconnectTransport(transport: HardwareConnectionTransport): Promise<void> {
    const reason = createHwkError({
      code: HardwareErrorCode.DeviceDisconnected,
      message: 'Ledger transport disconnected',
      params: { reason: 'disconnect' },
    });
    // A device event may already have removed the session. Only the running job
    // knows which transport its input key resolved to.
    const key = this._jobQueue.getActiveJob()?.deviceId;
    if (
      this._activeJobConnection?.transport === transport &&
      key !== undefined &&
      !isHardwareOperationId(key)
    ) {
      this._jobQueue.cancelActiveAndPending(key, reason);
    }
    const cancelConnection = (connectId: string) => {
      if (key !== connectId || !this._activeJobConnection) {
        this._jobQueue.cancelActiveAndPending(connectId, reason);
      }
    };
    const cleanup: Promise<void>[] = [];
    if (this._activeConnectionType === transport) {
      this._activeConnectionType = undefined;
      if (this._doConnectAbortController) {
        abortWithReason(this._doConnectAbortController, reason);
      }
      if (this._connectingConnectId) {
        const connectId = this._connectingConnectId;
        cancelConnection(connectId);
        cleanup.push(this.connector.cancel(connectId));
      }
    }
    if (transport === 'ble') {
      this._jobQueue.cancelActiveAndPending('__ledger_bind_ble__', reason);
      this._finishBleBinding('cancelled');
      this._selectedBleReconnectTargets.clear();
    }
    this._operations.endByTransport(transport, operation => {
      this._cancelOperationWork(operation, 'disconnect');
    });
    for (const [connectId, sessionId] of this._sessions) {
      if (this._sessionTransports.get(sessionId) === transport) {
        this._sessions.delete(connectId);
        this._sessionTransports.delete(sessionId);
        cancelConnection(connectId);
        cleanup.push(
          this._runConnectorTeardown(() => this.connector.disconnect(sessionId), {
            connectId,
            transport,
          })
        );
      }
    }
    await Promise.allSettled(cleanup);
  }

  async dispose(): Promise<void> {
    await this._resetStateAndDisconnectSessions();
    this.unregisterEventListeners();
    this.connector.reset();
    this.emitter.removeAllListeners();
  }

  uiResponse(response: UiResponseEvent): void {
    this._uiRegistry.resolve(response.type, response.payload);
  }

  // ---------------------------------------------------------------------------
  // Device management
  // ---------------------------------------------------------------------------

  async searchDevices(options?: SearchDevicesOptions): Promise<DeviceInfo[]> {
    return this._searchDevices(options);
  }

  private async _searchDevices(
    options?: SearchDevicesOptions,
    signal?: AbortSignal
  ): Promise<DeviceInfo[]> {
    debugLog('[LedgerAdapter][REQ]', { method: 'searchDevices', params: options });
    try {
      const searchTransport = (allowed: TransportType[]) => {
        if (options?.transportType) return options.transportType;
        if (!allowed.includes('ble')) return 'usb';
        return allowed.includes('hid') ? undefined : 'ble';
      };
      const available = this.getAvailableTransports();
      if (!options?.transportType && available.length === 0) return [];
      const transport = searchTransport(available);
      if (transport === 'usb' && !available.includes('hid')) return [];
      const permissionTransport = transport === 'usb' ? 'hid' : transport;
      await this._ensureDevicePermission(undefined, undefined, signal, permissionTransport);
      const allowed = this.getAvailableTransports();
      const scanTransport = transport ?? searchTransport(allowed);
      if (
        (scanTransport === 'ble' && !allowed.includes('ble')) ||
        (scanTransport === 'usb' && !allowed.includes('hid'))
      ) {
        return [];
      }
      if (options?.resetSession && scanTransport === 'ble') {
        await this.disconnectTransport('ble');
      } else if (options?.resetSession) {
        await this._resetStateAndDisconnectSessions();
      } else {
        await this._waitForTeardowns(scanTransport);
      }

      if (signal) LedgerAdapter._throwIfAborted(signal);
      const stateGeneration = this._stateGeneration;

      const devices = await this.connector.searchDevices(
        scanTransport
          ? { transportType: scanTransport, waitForAll: options?.waitForAllTransports }
          : undefined
      );
      if (signal) LedgerAdapter._throwIfAborted(signal);
      if (stateGeneration !== this._stateGeneration) {
        throw createHwkError({
          code: HardwareErrorCode.UserAborted,
          message: 'Ledger discovery was reset',
        });
      }

      // Replace cache with this round's raw result. DMK paths used as connectId
      // on USB are ephemeral — incremental writes leave stale entries.
      this._discoveredDevices.clear();
      for (const d of devices) {
        const info = this.connectorDeviceToDeviceInfo(d);
        if (
          d.connectId &&
          this._isTransportAllowed(info.connectionType === 'ble' ? 'ble' : 'usb')
        ) {
          this._discoveredDevices.set(d.connectId, info);
        }
      }

      if (this._discoveredDevices.size === 0) {
        await this._ensureDevicePermission(undefined, undefined, signal, permissionTransport);
      }

      const result = Array.from(this._discoveredDevices.values());
      debugLog('[LedgerAdapter][RES]', {
        method: 'searchDevices',
        success: true,
        payload: result,
      });
      return result;
    } catch (err) {
      const e = err as Record<string, unknown> | null | undefined;
      debugLog('[LedgerAdapter][RES]', {
        method: 'searchDevices',
        success: false,
        error: { message: e?.message, _tag: e?._tag, code: e?.code ?? e?.errorCode },
      });
      throw err;
    }
  }

  async searchDeviceTargets(options?: SearchDevicesOptions): Promise<DeviceSearchTarget[]> {
    const devices = await this.searchDevices(options);
    return devices.map(device => toPhysicalDeviceSearchTarget('ledger', device));
  }

  // USB single-session invariant: evict all sessions, best-effort (see connectDevice).
  private async _evictAllSessions(preserveOperationId?: string): Promise<void> {
    this._operations.endAll('explicit', preserveOperationId);
    if (this._sessions.size === 0) return;
    const stale = [...this._sessions.values()];
    this._sessions.clear();
    for (const sid of stale) this._sessionTransports.delete(sid);
    await this._runConnectorTeardown(async () => {
      for (const sid of stale) {
        try {
          await this.connector.disconnect(sid);
        } catch {
          // best-effort
        }
      }
    });
  }

  // Layer 2 retry budget after connection-class error. Each round delegates
  // to Layer 1 (which owns the unlock prompt). Layer 2 never emits UI itself.
  private static readonly MAX_BUSINESS_RETRY_BUDGET = 3;

  // Stuck-app (APDU 0x6901) retry pause. Ledger Stax often returns 6901 when
  // OpenAppCommand lands mid-transition right after CloseApp; a short wait
  // lets the device finish its UI animation before we retry once.
  private static readonly STUCK_APP_RETRY_DELAY_MS = 500;

  // Layer 1 confirm budget. After N failed Confirm cycles (user keeps clicking
  // Confirm but device never shows up / never unlocks), throw DeviceNotFound
  // instead of looping forever.
  private static readonly MAX_DOCONNECT_CONFIRMS = 3;

  // Cached cancel reason — used as fallback when signal.reason isn't
  // populated by the runtime (Hermes/RN). Set in cancel(), cleared shortly.
  private _lastCancelReason: Error | undefined;

  private readonly _activeOperationJobs = new Set<string>();

  private readonly _pendingOperationDisconnects = new Set<string>();

  // Throttle AppInstallProgress by progress delta — DMK streams much faster
  // than UIs need. Final frame (progress >= 1) always passes.
  private static readonly APP_INSTALL_PROGRESS_MIN_DELTA = 0.05;

  private _installProgressLastEmittedValue = -Infinity;

  private _installProgressLastKey: string | undefined;

  private static _createDeviceBusyError(method: string): Error {
    return Object.assign(new Error(`Ledger device is busy while calling ${method}`), {
      code: HardwareErrorCode.DeviceBusy,
    });
  }

  async connectDevice(searchTargetId: string): Promise<Response<string>> {
    // Rejects while busy: both this and acquireOperation evict before connecting,
    // so two at once would break the single-session invariant.
    try {
      return await this._jobQueue.enqueue(
        searchTargetId || '__ledger_connect__',
        async signal => {
          const connected = await this._connectTarget(searchTargetId, undefined, signal);
          if (!connected.success) return connected;
          return this._createOperation(searchTargetId, connected.payload);
        },
        {
          label: 'connectDevice',
          rejectIfBusy: true,
          busyError: LedgerAdapter._createDeviceBusyError('connectDevice'),
        }
      );
    } catch (error) {
      return this.errorToFailure(error);
    }
  }

  /** Binds the picked BLE device; with a recorded wallet identity it must match first. */
  async bindBleDevice(params: BindBleDeviceParams): Promise<Response<string>> {
    const identity = params.identity?.vendor === 'ledger' ? params.identity : undefined;
    const identities = identity ? [identity, ...(params.fallbackIdentities ?? [])] : [];
    try {
      return await this._jobQueue.enqueue(
        '__ledger_bind_ble__',
        async signal => {
          await this._ensureDevicePermission(undefined, undefined, signal, 'ble');
          if (!this.getAvailableTransports().includes('ble')) {
            throw createHwkError({
              code: HardwareErrorCode.TransportNotAvailable,
              message: 'Ledger Bluetooth transport is not available',
            });
          }
          this._activeConnectionType = 'ble';
          const attempt: LedgerConnectionAttempt = {
            extra: params.extra,
            bindingReason: 'manual-rebind',
            deferBindingSave: Boolean(identity),
          };
          try {
            const connectId = await this._connectFirstOrSelect(
              [],
              undefined,
              true,
              undefined,
              attempt,
              signal
            );
            const pending = attempt.pendingBinding;
            if (identity && pending) {
              attempt.pendingBinding = undefined;
              const sessionId = this._sessions.get(connectId);
              if (!sessionId) {
                throw createHwkError({
                  code: HardwareErrorCode.DeviceDisconnected,
                  message: 'Selected Ledger connection ended',
                });
              }
              const checked = await this._fingerprintFirstOpenableChain(
                identities,
                (chain, autoInstallApp) =>
                  this._computeChainFingerprint(chain, (method, callParams) =>
                    this._runConnectorCall(
                      connectId,
                      method,
                      callParams,
                      signal,
                      undefined,
                      undefined,
                      { autoInstallApp },
                      { connection: { connectId, sessionId } }
                    )
                  )
              );
              if (checked.fingerprint !== checked.identity.value) {
                await this._dropSession(connectId, signal);
                throw createHwkError({
                  code: HardwareErrorCode.DeviceMismatch,
                  message: formatDeviceMismatchError(checked.identity.value, checked.fingerprint),
                });
              }
              await this._saveSelectedBleBinding(
                connectId,
                pending.requestId,
                attempt,
                undefined,
                signal,
                checked.identity
              );
            }
            if (!attempt.bindingSaved) {
              await this._dropSession(connectId, signal);
              // A business call can shrug off an unsaved binding, but here
              // saving the binding is the operation.
              throw createHwkError({
                code: HardwareErrorCode.UnknownError,
                message: 'Bluetooth binding could not be saved',
                origin: 'host',
              });
            }
            return success(connectId);
          } catch (error) {
            this._finishBleBinding(signal.aborted ? 'cancelled' : 'failed');
            throw error;
          } finally {
            this._activeJobConnection = undefined;
          }
        },
        {
          label: 'bindBleDevice',
          rejectIfBusy: true,
          busyError: LedgerAdapter._createDeviceBusyError('bindBleDevice'),
        }
      );
    } catch (error) {
      return this.errorToFailure(error);
    }
  }

  async acquireOperation(
    connectId: string,
    context: IHardwareConnectionContext
  ): Promise<Response<string>> {
    try {
      return await this._jobQueue.enqueue(
        connectId || '__ledger_acquire__',
        async signal => {
          const transport = this._isBleConnection() ? 'ble' : 'usb';
          const hint = context.knownConnections?.find(
            connection => connection.transport === transport
          );
          const target = hint && hint.transport !== 'qr' ? hint.connectId : connectId;
          await this._ensureDevicePermission(
            target,
            undefined,
            signal,
            this._permissionTransport(context)
          );
          const attempt: LedgerConnectionAttempt = {
            ...context,
            extra: context.extra ? { ...context.extra } : undefined,
            // The operation's calls decide whether the pick is the right wallet.
            deferBindingSave: true,
          };
          try {
            const resolvedConnectId = await this.ensureConnected(
              target,
              signal,
              true,
              undefined,
              attempt
            );
            LedgerAdapter._throwIfAborted(signal);
            const result = this._createOperation(connectId, resolvedConnectId);
            if (result.success && attempt.pendingBinding) {
              this._pendingOperationBindings.set(result.payload, attempt);
            }
            return result;
          } catch (error) {
            this._finishBleBinding(signal.aborted ? 'cancelled' : 'failed');
            throw error;
          }
        },
        {
          label: 'acquireOperation',
          rejectIfBusy: true,
          busyError: LedgerAdapter._createDeviceBusyError('acquireOperation'),
        }
      );
    } catch (error) {
      return this.errorToFailure(error);
    }
  }

  private _createOperation(searchTargetId: string, resolvedConnectId: string): Response<string> {
    this._operations.endByConnectionKey(resolvedConnectId, 'explicit');
    const sessionId = this._sessions.get(resolvedConnectId);
    if (sessionId) this._operations.endByConnectionKey(sessionId, 'explicit');
    // Use the transport the adapter selected: a session connect overwrites the
    // discovery snapshot with whatever the connector reports.
    const connectionType: ConnectionType =
      (sessionId && this._sessionTransports.get(sessionId)) ||
      (this._isBleConnection() ? 'ble' : 'usb');
    const device = this._discoveredDevices.get(resolvedConnectId) ?? {
      vendor: 'ledger' as const,
      model: 'unknown',
      firmwareVersion: '',
      deviceId: '',
      connectId: resolvedConnectId,
      connectionType,
    };
    const operation = this._operations.create({
      searchTargetId,
      connectId: resolvedConnectId,
      device,
      connectionType,
      connectionKeys: [this._sessions.get(resolvedConnectId) ?? ''],
    });
    return success(operation.operationId);
  }

  private async _connectTarget(
    connectId: string,
    preserveOperationId?: string,
    signal?: AbortSignal
  ): Promise<Response<string>> {
    debugLog('[LedgerAdapter][REQ]', { method: 'connectDevice', connectId, params: { connectId } });
    try {
      const discoveredType = this._discoveredDevices.get(connectId)?.connectionType;
      this._assertConnectorReady('connectDevice', {
        connectId,
        transport: connectId ? discoveredType : undefined,
      });
      const transport =
        discoveredType === 'usb' || discoveredType === 'ble'
          ? discoveredType
          : this._activeConnectionType ?? (this.connector.connectionType === 'ble' ? 'ble' : 'usb');
      if (transport === 'ble' && !connectId) {
        throw Object.assign(new Error('Ledger BLE connectId is required.'), {
          code: HardwareErrorCode.DeviceNotFound,
        });
      }

      await this._ensureDevicePermission(
        connectId,
        undefined,
        signal,
        transport === 'ble' ? 'ble' : 'hid'
      );
      this._assertTransportAllowed(transport);
      if (signal) LedgerAdapter._throwIfAborted(signal);
      this._activeConnectionType = transport;

      // A new explicit selection owns a fresh operation. Retire any session
      // that could otherwise let an older operation id reach the new one.
      const isMultiTransport = (this.connector.availableTransports?.length ?? 0) > 1;
      if (!isMultiTransport && this._isBleConnection()) {
        const previousSessionId = this._sessions.get(connectId);
        this._operations.endByConnectionKey(connectId, 'explicit', preserveOperationId);
        if (previousSessionId) {
          this._operations.endByConnectionKey(previousSessionId, 'explicit', preserveOperationId);
          this._sessions.delete(connectId);
          await this.connector.disconnect(previousSessionId).catch(() => undefined);
        }
      } else {
        await this._evictAllSessions(preserveOperationId);
      }
      if (signal) LedgerAdapter._throwIfAborted(signal);

      const stateGeneration = this._stateGeneration;
      const releaseOperation = this._retainConnectorOperation(`connect:${connectId}`);
      let session: Awaited<ReturnType<IConnector['connect']>>;
      this._connectingConnectId = connectId;
      try {
        session = this.connector.availableTransports?.length
          ? await this.connector.connect(connectId, {
              transportType: transport,
            })
          : await this.connector.connect(connectId);
        if (
          signal?.aborted ||
          stateGeneration !== this._stateGeneration ||
          !this._isTransportAllowed(transport)
        ) {
          await this.connector.disconnect(session.sessionId).catch(() => undefined);
          throw Object.assign(new Error('Ledger connection aborted'), {
            code: HardwareErrorCode.UserAborted,
          });
        }
      } finally {
        if (this._connectingConnectId === connectId) this._connectingConnectId = undefined;
        releaseOperation();
      }
      const resolvedConnectId = session.deviceInfo?.connectId || connectId;
      this._sessions.set(resolvedConnectId, session.sessionId);
      this._sessionTransports.set(session.sessionId, transport);

      if (session.deviceInfo) {
        this._discoveredDevices.set(resolvedConnectId, session.deviceInfo);
      }

      const result = success(resolvedConnectId);
      debugLog('[LedgerAdapter][RES]', { method: 'connectDevice', success: true, payload: result });
      return result;
    } catch (err) {
      const failureResult = this.errorToFailure<string>(err);
      debugLog('[LedgerAdapter][RES]', {
        method: 'connectDevice',
        success: false,
        payload: failureResult,
      });
      return failureResult;
    }
  }

  async releaseOperation(operationId: string): Promise<void> {
    // Only a live operation owns work; an ended one's connectId may already serve a newer one.
    const operation = this._operations.findActive(operationId);
    if (operation) this._cancelOperationWork(operation);
    const endedOperation = this._operations.release(operationId);
    if (!endedOperation || this._bareCallMayUseConnection(endedOperation)) return;
    const { connectId } = endedOperation;
    debugLog('[LedgerAdapter][REQ]', {
      method: 'releaseOperation',
      connectId,
      params: { connectId },
    });
    try {
      await this._releaseOperationConnection(endedOperation);
      debugLog('[LedgerAdapter][RES]', { method: 'releaseOperation', success: true });
    } catch (err) {
      const e = err as Record<string, unknown> | null | undefined;
      debugLog('[LedgerAdapter][RES]', {
        method: 'releaseOperation',
        success: false,
        error: { message: e?.message, _tag: e?._tag, code: e?.code ?? e?.errorCode },
      });
      throw err;
    }
  }

  /**
   * Ends a released operation's calls and prompts before teardown, which otherwise waits on a call
   * that waits on a prompt nobody will answer. Device I/O already on the wire still drains.
   */
  private _cancelOperationWork(
    operation: NonNullable<ReturnType<OperationRegistry['find']>>,
    endReason: 'explicit' | 'disconnect' = 'explicit'
  ): void {
    const { operationId } = operation;
    const reason = createHwkError({
      code: HardwareErrorCode.OperationEnded,
      message:
        endReason === 'disconnect'
          ? 'Ledger transport disconnected'
          : 'Ledger operation was released',
      params: { operationId, reason: endReason },
    });
    // Only calls pinned to this operation are its own; a call by bare connectId on the same device
    // belongs to its caller and keeps running.
    const queueKey = ledgerQueueKey({ operationId });
    const ownsRunningCall = this._jobQueue.getActiveJob()?.deviceId === queueKey;
    this._jobQueue.cancelActiveAndPending(queueKey, reason);
    if (!ownsRunningCall) return;
    this._uiRegistry.cancel(undefined, undefined, operationId);
    // Ledger cannot recall a prompt already on its screen, but dropping the pending device action
    // lets teardown finish now instead of waiting for the user or the interactive timeout.
    void this.connector.cancel(this._sessions.get(operation.connectId) ?? operation.connectId);
  }

  /**
   * A running call by bare connectId (or still resolving its device by identity) may be on this
   * connection, e.g. waiting for an unlock; its later stages need it, so it stays cached for that
   * caller like any bare call's session. A lost connection is torn down regardless.
   */
  private _bareCallMayUseConnection(
    operation: NonNullable<ReturnType<OperationRegistry['find']>>
  ): boolean {
    const activeKey = this._jobQueue.getActiveJob()?.deviceId;
    return (
      activeKey !== undefined &&
      !isHardwareOperationId(activeKey) &&
      (activeKey === operation.connectId ||
        activeKey === LEDGER_DEFAULT_QUEUE_KEY ||
        operation.connectionKeys.includes(activeKey))
    );
  }

  private async _releaseOperationConnection(
    operation: NonNullable<ReturnType<OperationRegistry['find']>>
  ): Promise<void> {
    const sessionIds = new Set<string>();
    for (const [connectId, sessionId] of this._sessions) {
      if (
        connectId === operation.connectId ||
        operation.connectionKeys.includes(connectId) ||
        operation.connectionKeys.includes(sessionId)
      ) {
        this._sessions.delete(connectId);
        sessionIds.add(sessionId);
      }
    }
    for (const sessionId of sessionIds) {
      await this._runConnectorTeardown(() =>
        this.connector.disconnect(sessionId).catch(() => undefined)
      );
    }
  }

  private async _releaseLostOperationConnection(operationId: string): Promise<void> {
    const endedOperation = this._operations.end(operationId, 'disconnect');
    if (!endedOperation) return;
    this._discoveredDevices.delete(endedOperation.connectId);
    await this._releaseOperationConnection(endedOperation);
  }

  async getDeviceInfo(
    connectIdOrOperationId: string,
    deviceId: string
  ): Promise<Response<DeviceInfo>> {
    let connectId: string;
    try {
      connectId = isHardwareOperationId(connectIdOrOperationId)
        ? this._operations.resolve(connectIdOrOperationId).connectId
        : connectIdOrOperationId;
    } catch (error) {
      return this.errorToFailure<DeviceInfo>(error);
    }
    debugLog('[LedgerAdapter][REQ]', {
      method: 'getDeviceInfo',
      connectId,
      params: { connectId, deviceId },
    });
    try {
      await this._ensureDevicePermission(connectId, deviceId);

      // Look up the device in the cache populated by event handlers / searchDevices.
      // Try connectId first (the USB path), then fall back to scanning by deviceId.
      const cached =
        this._discoveredDevices.get(connectId) ??
        Array.from(this._discoveredDevices.values()).find(d => d.deviceId === deviceId);

      if (cached) {
        const result = success(cached);
        debugLog('[LedgerAdapter][RES]', {
          method: 'getDeviceInfo',
          success: true,
          payload: result,
        });
        return result;
      }

      const notFound = failure(
        HardwareErrorCode.DeviceNotFound,
        'Device not found in cache. Call searchDevices() or wait for a device-connected event first.'
      );
      debugLog('[LedgerAdapter][RES]', {
        method: 'getDeviceInfo',
        success: false,
        payload: notFound,
      });
      return notFound;
    } catch (err) {
      const e = err as Record<string, unknown> | null | undefined;
      debugLog('[LedgerAdapter][RES]', {
        method: 'getDeviceInfo',
        success: false,
        error: { message: e?.message, _tag: e?._tag, code: e?.code ?? e?.errorCode },
      });
      return this.errorToFailure<DeviceInfo>(err);
    }
  }

  allNetworkGetAddress = createAllNetworkGetAddress({
    callChain: this.callChain.bind(this),
    getChainFingerprint: async (connectId, chain, context) => {
      try {
        const fingerprint = await this._computeChainFingerprint(chain, (method, params) =>
          this.connectorCall(connectId, method, params, undefined, undefined, undefined, context)
        );
        return success(fingerprint);
      } catch (error) {
        return this.errorToFailure<string>(error);
      }
    },
    retainOperation: operationId => this._operations.retain(operationId),
    errorToFailure: <T>(error: unknown) => this.errorToFailure<T>(error),
    createCancelScope: queueKey => this._jobQueue.createCancelScope(queueKey),
    releaseBundle: (context, signal) => this._dropUncheckedBundlePick(context, signal),
  });

  /** A bundle's BLE pick that no item got past the wallet check is not kept. */
  private async _dropUncheckedBundlePick(
    context: LedgerInstallAppContext,
    signal: AbortSignal
  ): Promise<void> {
    const { connection } = context;
    const owner = connection ? this._pendingPickBindings.get(connection.connectId) : undefined;
    if (!connection || !owner) return;
    this._pendingPickBindings.delete(connection.connectId);
    this._discardPendingBinding(owner, signal.aborted ? 'cancelled' : 'failed');
    if (this._sessions.get(connection.connectId) === connection.sessionId) {
      await this._dropSession(connection.connectId, signal);
    }
  }

  // ---------------------------------------------------------------------------
  // Chain call helper
  // ---------------------------------------------------------------------------

  private async callChain<T>(
    connectId: string,
    deviceId: string,
    chain: string,
    method: string,
    params: unknown,
    commonParams?: ICommonCallParams,
    skipFingerprint = false,
    installContext?: LedgerInstallAppContext
  ): Promise<Response<T>> {
    try {
      const result = await this.connectorCall(
        connectId,
        method,
        params,
        {
          chain: chain as ChainForFingerprint,
          deviceId,
          skipFingerprint,
        },
        undefined,
        commonParams,
        installContext
      );
      return success(result as T);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  private static normalizeCallArgs(
    connectId: NullableCallArg<string>,
    deviceId: NullableCallArg<string>,
    params: NullableCallArg<unknown>
  ): {
    connectId: string;
    deviceId: string;
    params: unknown;
  } {
    return {
      connectId: connectId ?? '',
      deviceId: deviceId ?? '',
      params: params ?? {},
    };
  }

  private static splitCommonParams(params: unknown): {
    commonParams: ICommonCallParams;
    rest: unknown;
  } {
    if (params && typeof params === 'object') {
      const {
        autoInstallApp,
        operationId,
        passphraseState: _passphraseState,
        useEmptyPassphrase: _useEmptyPassphrase,
        knownConnections,
        extra,
        allowDeviceSelection,
        supportedTransports,
        ...rest
      } = params as Record<string, unknown>;
      return {
        commonParams: {
          autoInstallApp: typeof autoInstallApp === 'boolean' ? autoInstallApp : undefined,
          operationId: typeof operationId === 'string' ? operationId : undefined,
          ...pickConnectionContext({
            knownConnections,
            extra,
            allowDeviceSelection,
            supportedTransports,
          }),
        },
        rest,
      };
    }
    return { commonParams: {}, rest: params ?? {} };
  }

  private callChainWithMergedParams<T>(
    connectId: NullableCallArg<string>,
    deviceId: NullableCallArg<string>,
    chain: ChainForFingerprint,
    method: string,
    params: NullableCallArg<unknown>
  ): Promise<Response<T>> {
    const normalized = LedgerAdapter.normalizeCallArgs(connectId, deviceId, params);
    const { commonParams, rest } = LedgerAdapter.splitCommonParams(normalized.params);
    return this.callChain<T>(
      normalized.connectId,
      normalized.deviceId,
      chain,
      method,
      rest,
      commonParams
    );
  }

  // ---------------------------------------------------------------------------
  // EVM chain methods
  // ---------------------------------------------------------------------------

  evmGetAddress(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<EvmGetAddressParams>
  ) {
    return this.callChainWithMergedParams<EvmAddress>(
      connectId,
      deviceId,
      'evm',
      'evmGetAddress',
      params
    );
  }

  evmSignTransaction(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<EvmSignTxLedgerParams>
  ) {
    return this.callChainWithMergedParams<EvmSignedTx>(
      connectId,
      deviceId,
      'evm',
      'evmSignTransaction',
      params
    );
  }

  evmSignMessage(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<EvmSignMsgParams>
  ) {
    return this.callChainWithMergedParams<EvmSignature>(
      connectId,
      deviceId,
      'evm',
      'evmSignMessage',
      params
    );
  }

  evmSignTypedData(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<EvmSignTypedDataParams>
  ) {
    return this.callChainWithMergedParams<EvmSignature>(
      connectId,
      deviceId,
      'evm',
      'evmSignTypedData',
      params
    );
  }

  // ---------------------------------------------------------------------------
  // BTC chain methods
  // ---------------------------------------------------------------------------

  btcGetAddress(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<BtcGetAddressParams>
  ) {
    return this.callChainWithMergedParams<BtcAddress>(
      connectId,
      deviceId,
      'btc',
      'btcGetAddress',
      params
    );
  }

  btcGetPublicKey(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<BtcGetPublicKeyParams>
  ) {
    return this.callChainWithMergedParams<BtcPublicKey>(
      connectId,
      deviceId,
      'btc',
      'btcGetPublicKey',
      params
    );
  }

  btcSignTransaction(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<BtcSignTxParams>
  ) {
    return this.callChainWithMergedParams<BtcSignedTx>(
      connectId,
      deviceId,
      'btc',
      'btcSignTransaction',
      params
    );
  }

  btcSignPsbt(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<BtcSignPsbtParams>
  ) {
    return this.callChainWithMergedParams<BtcSignedPsbt>(
      connectId,
      deviceId,
      'btc',
      'btcSignPsbt',
      params
    );
  }

  btcSignMessage(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<BtcSignMsgParams>
  ) {
    return this.callChainWithMergedParams<BtcSignature>(
      connectId,
      deviceId,
      'btc',
      'btcSignMessage',
      params
    );
  }

  btcGetMasterFingerprint(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCommonParams
  ) {
    return this.callChainWithMergedParams<{ masterFingerprint: string }>(
      connectId,
      deviceId,
      'btc',
      'btcGetMasterFingerprint',
      params
    );
  }

  // ---------------------------------------------------------------------------
  // SOL chain methods
  // ---------------------------------------------------------------------------

  solGetAddress(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<SolGetAddressParams>
  ) {
    return this.callChainWithMergedParams<SolAddress>(
      connectId,
      deviceId,
      'sol',
      'solGetAddress',
      params
    );
  }

  solSignTransaction(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<SolSignTxParams>
  ) {
    return this.callChainWithMergedParams<SolSignedTx>(
      connectId,
      deviceId,
      'sol',
      'solSignTransaction',
      params
    );
  }

  solSignMessage(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<SolSignMsgParams>
  ) {
    return this.callChainWithMergedParams<SolSignature>(
      connectId,
      deviceId,
      'sol',
      'solSignMessage',
      params
    );
  }

  // ---------------------------------------------------------------------------
  // TRON chain methods
  // ---------------------------------------------------------------------------

  tronGetAddress(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<TronGetAddressParams>
  ) {
    return this.callChainWithMergedParams<TronAddress>(
      connectId,
      deviceId,
      'tron',
      'tronGetAddress',
      params
    );
  }

  tronSignTransaction(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<TronSignTxParams>
  ) {
    return this.callChainWithMergedParams<TronSignedTx>(
      connectId,
      deviceId,
      'tron',
      'tronSignTransaction',
      params
    );
  }

  async tronSignMessage(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<TronSignMsgParams>
  ): Promise<Response<TronSignature>> {
    // The Ledger TRON app signs TIP-191 signMessageV2 only.
    if (params?.messageType !== 'V2') {
      return failure(
        HardwareErrorCode.MethodNotSupported,
        'Ledger signs TRON messages as TIP-191 signMessageV2 only (messageType: "V2")'
      );
    }
    return this.callChainWithMergedParams<TronSignature>(
      connectId,
      deviceId,
      'tron',
      'tronSignMessage',
      params
    );
  }

  // ---------------------------------------------------------------------------
  // Zcash chain methods (viewing key + shielded address reads; Zcash app >= 3.8.0)
  // ---------------------------------------------------------------------------

  zcashGetFullViewingKey(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<ZcashGetFullViewingKeyParams>
  ) {
    return this.callChainWithMergedParams<ZcashFullViewingKey>(
      connectId,
      deviceId,
      'zcash',
      'zcashGetFullViewingKey',
      params
    );
  }

  zcashGetShieldedAddress(
    connectId?: string | null,
    deviceId?: string | null,
    params?: LedgerCallParams<ZcashGetShieldedAddressParams>
  ) {
    return this.callChainWithMergedParams<ZcashShieldedAddress>(
      connectId,
      deviceId,
      'zcash',
      'zcashGetShieldedAddress',
      params
    );
  }

  // ---------------------------------------------------------------------------
  // App management: OS-level app install/list, no fingerprint or chain dispatch.
  // ---------------------------------------------------------------------------

  async installApp(connectId: string, appName: string): Promise<Response<void>> {
    try {
      // Progress is emitted from the connector via a 'ui-event'
      // AppInstallProgress variant (see uiEventForwarder); no callback is
      // passed here so installApp params stay fully serializable across
      // IHardwareBridge.
      await this.connectorCall(connectId, 'installApp', { appName });
      return success(undefined);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  async listInstalledApps(connectId: string): Promise<Response<AppMetadata[]>> {
    try {
      const result = await this.connectorCall(connectId, 'listInstalledApps', {});
      return success(result as AppMetadata[]);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  // Offline app-presence + unlock probe. No manager-api catalog (unlike listInstalledApps).
  async listInstalledNames(connectId: string): Promise<Response<string[]>> {
    try {
      const result = await this.connectorCall(connectId, 'listInstalledNames', {});
      return success(result as string[]);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  async listAvailableApps(connectId: string): Promise<Response<AppMetadata[]>> {
    try {
      const result = await this.connectorCall(connectId, 'listAvailableApps', {});
      return success(result as AppMetadata[]);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  async getLedgerFirmwareVersion(connectId: string): Promise<Response<FirmwareVersion>> {
    try {
      const result = await this.connectorCall(connectId, 'getFirmwareVersion', {});
      return success(result as FirmwareVersion);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  async getLedgerDeviceInfo(connectId: string): Promise<Response<LedgerDeviceInfo>> {
    try {
      const result = await this.connectorCall(connectId, 'getDeviceInfo', {});
      return success(result as LedgerDeviceInfo);
    } catch (err) {
      return this.errorToFailure(err);
    }
  }

  /**
   * Runs Ledger's official genuine check (DMK GenuineCheckDeviceAction) over the
   * SAME secure-channel backend as app install
   * (wss://scriptrunner.api.live.ledger.com/update/genuine). It returns Ledger's
   * HSM verdict (`verified`) and a stable per-device id = sha3-256 of the device
   * attestation public key, which DMK reads inside that session. The id survives
   * wipe/recovery and cannot be forged from a seed.
   *
   * Requires network access to Ledger's backend and an on-device
   * "Allow secure connection" confirmation the first time.
   */
  async verifyDeviceAuthenticity(
    connectId: string,
    params: DeviceAuthenticityParams = {}
  ): Promise<Response<DeviceAuthenticityResult>> {
    const waitForPrevious = this._deviceAuthenticityQueueTail;
    let releaseQueue: () => void = () => undefined;
    this._deviceAuthenticityQueueTail = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });
    await waitForPrevious;
    try {
      return await this._verifyDeviceAuthenticityExclusive(connectId, params);
    } finally {
      releaseQueue();
    }
  }

  private async _verifyDeviceAuthenticityExclusive(
    connectId: string,
    params: DeviceAuthenticityParams
  ): Promise<Response<DeviceAuthenticityResult>> {
    const relayUrl = params.ledgerGenuineCheckWebSocketUrl;
    try {
      if (relayUrl) {
        if (!this.connector.configure) {
          return failure(
            HardwareErrorCode.MethodNotSupported,
            'This Ledger connector does not support genuine-check relay configuration'
          );
        }
        await this.connector.configure({ ledgerGenuineCheckWebSocketUrl: relayUrl });
        await this._resetStateAndDisconnectSessions();
      }
      const result = (await this.connectorCall(connectId, 'getDeviceGenuineCheck', {})) as {
        isGenuine: boolean;
        deviceId?: string;
      };
      if (!result.isGenuine) {
        return success({
          vendor: 'ledger' as const,
          verified: false,
        });
      }
      if (!result.deviceId) {
        // The genuine verdict came back, but DMK did not surface a deviceId
        // (server did not drive GET CERTIFICATE, or the certificate failed to
        // parse). Without an id there is nothing to record for accounting.
        return failure(
          HardwareErrorCode.UnknownError,
          `Genuine check completed (isGenuine=${result.isGenuine}) but no deviceId was captured`
        );
      }
      return success({
        vendor: 'ledger' as const,
        verified: result.isGenuine,
        deviceId: result.deviceId,
      });
    } catch (err) {
      return this.errorToFailure(err);
    } finally {
      if (relayUrl) {
        try {
          await this.connector.configure?.({ ledgerGenuineCheckWebSocketUrl: undefined });
          await this._resetStateAndDisconnectSessions();
        } catch {
          // Fail safe: reset() also clears the one-shot relay URL in connectors
          // that implement runtime relay configuration.
          this.connector.reset();
          await this._resetStateAndDisconnectSessions();
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  on<K extends keyof HardwareEventMap>(
    event: K,
    listener: (event: HardwareEventMap[K]) => void
  ): void;

  on(event: string, listener: DeviceEventListener): void;

  on(event: string, listener: (event: HardwareEvent) => void): void {
    this.emitter.on(event, listener);
  }

  off<K extends keyof HardwareEventMap>(
    event: K,
    listener: (event: HardwareEventMap[K]) => void
  ): void;

  off(event: string, listener: DeviceEventListener): void;

  off(event: string, listener: (event: HardwareEvent) => void): void {
    this.emitter.off(event, listener);
  }

  cancel(connectId?: string): void {
    // A named id that no longer resolves has nothing to cancel; it must not fall
    // through to the untargeted form and take down an unrelated operation.
    const namedOperationIsLive = (id: string): boolean => {
      try {
        this._operations.resolve(id);
        return true;
      } catch {
        // Ended (tombstoned) and never-existed both land here, and neither
        // leaves anything to cancel.
        return false;
      }
    };
    if (isHardwareOperationId(connectId) && !namedOperationIsLive(connectId)) {
      debugLog('[LedgerAdapter] cancel target already ended; nothing to cancel', {
        connectId,
      });
      return;
    }

    const userAbortReason = Object.assign(new Error('User aborted operation'), {
      code: HardwareErrorCode.UserAborted,
      _tag: ERROR_TAG.UserAborted,
    });

    // Hermes/RN may not populate signal.reason; _abortable falls back to this
    // cached reason, cleared shortly so it cannot taint a later abort.
    this._lastCancelReason = userAbortReason;
    setTimeout(() => {
      if (this._lastCancelReason === userAbortReason) {
        this._lastCancelReason = undefined;
      }
    }, 2000);

    const activeJobId = this._jobQueue.getActiveJob()?.deviceId;
    let operationId: string | undefined;
    if (isHardwareOperationId(connectId)) {
      operationId = connectId;
    } else if (!connectId && isHardwareOperationId(activeJobId)) {
      operationId = activeJobId;
    }
    let resolvedConnectId = connectId;
    if (operationId) {
      try {
        resolvedConnectId = this._operations.resolve(operationId).connectId;
      } catch {
        // Still live per the guard above, but its binding is gone: cancel what
        // this adapter is doing rather than guessing at a session.
        resolvedConnectId = undefined;
      }
    }

    const interactionForPhysicalId =
      !operationId && connectId ? this._operations.findActiveByConnectionKey(connectId) : undefined;

    const pendingOperationId = operationId ?? interactionForPhysicalId?.operationId;

    // A named cancel clears only its own operation's prompts; an unresolvable
    // name clears nothing. No name at all is full teardown.
    if (!connectId) {
      this._uiRegistry.cancel();
    } else if (pendingOperationId) {
      this._uiRegistry.cancel(undefined, undefined, pendingOperationId);
    }
    this._finishBleBinding('cancelled');
    if (!connectId) this._pendingOperationBindings.clear();
    else if (pendingOperationId) this._pendingOperationBindings.delete(pendingOperationId);

    // A bundle without operationId queues under the raw connectId while its owning
    // operation is a second key, so cancel both. With neither, every job goes.
    const queueKeys = new Set<string>();
    if (connectId) queueKeys.add(ledgerQueueKey({ connectId }));
    if (pendingOperationId) queueKeys.add(ledgerQueueKey({ operationId: pendingOperationId }));
    if (queueKeys.size) {
      let cancelledAnyJob = false;
      for (const key of queueKeys) {
        cancelledAnyJob =
          this._jobQueue.cancelActiveAndPending(key, userAbortReason) || cancelledAnyJob;
      }
      debugLog('[LedgerAdapter] cancel routed to queue keys', {
        queueKeys: [...queueKeys],
        cancelledAnyJob,
      });
    } else {
      this._jobQueue.cancelActiveAndPending(undefined, userAbortReason);
    }

    // Snapshot guard: only abort if connect is actually in flight (avoids
    // hitting a NEW controller from a restart between resolve and re-entry).
    // A named cancel reaches an in-flight connect only when it runs for the cancelled job or
    // targets the cancelled device; another device being connected (and paired) meanwhile must
    // survive closing this one.
    const connectingConnectId = this._connectingConnectId;
    const targetKeys = new Set(
      [
        connectId,
        resolvedConnectId,
        ...(pendingOperationId
          ? this._operations.find(pendingOperationId)?.connectionKeys ?? []
          : []),
      ].filter(Boolean)
    );
    const ownsPendingConnect =
      !connectId ||
      (activeJobId !== undefined && queueKeys.has(activeJobId)) ||
      (connectingConnectId !== undefined && targetKeys.has(connectingConnectId));
    if (activeJobId === undefined || ownsPendingConnect) {
      if (resolvedConnectId) {
        const sessionId = this._sessions.get(resolvedConnectId) ?? resolvedConnectId;
        void this.connector.cancel(sessionId);
      } else {
        for (const sid of this._sessions.values()) void this.connector.cancel(sid);
      }
    }
    if (this._connectingPromise && ownsPendingConnect && this._doConnectAbortController) {
      abortWithReason(this._doConnectAbortController, userAbortReason);
    }
    if (connectingConnectId && ownsPendingConnect) void this.connector.cancel(connectingConnectId);
  }

  // ---------------------------------------------------------------------------
  // Chain fingerprint
  // ---------------------------------------------------------------------------

  /** A non-empty deviceId is an expected chain fingerprint, not a transport identifier. */
  async getChainFingerprint(
    connectId: string,
    deviceId: string,
    chain: ChainForFingerprint
  ): Promise<Response<string>> {
    try {
      const fingerprint = await this._computeChainFingerprint(chain, (method, params) =>
        this.connectorCall(connectId, method, params, undefined, deviceId)
      );
      if (deviceId) {
        if (fingerprint !== deviceId) {
          return failure(
            HardwareErrorCode.DeviceMismatch,
            formatDeviceMismatchError(deviceId, fingerprint)
          );
        }
      }
      return success(fingerprint);
    } catch (err) {
      debugError('[LedgerAdapter] getChainFingerprint error:', chain, err);
      return this.errorToFailure(err);
    }
  }

  /**
   * Fingerprints the first recorded chain whose app the device can open. Only a missing app
   * moves on to the next chain; when every app is missing, the first chain offers its install.
   */
  private async _fingerprintFirstOpenableChain(
    identities: Extract<WalletIdentity, { vendor: 'ledger' }>[],
    fingerprintOf: (chain: ChainForFingerprint, autoInstallApp: boolean) => Promise<string>
  ): Promise<{ identity: Extract<WalletIdentity, { vendor: 'ledger' }>; fingerprint: string }> {
    const [first] = identities;
    if (identities.length > 1) {
      for (const identity of identities) {
        try {
          return { identity, fingerprint: await fingerprintOf(identity.chain, false) };
        } catch (error) {
          const isAppMissing =
            isAppNotInstalledError(error) ||
            (error as { code?: number })?.code === HardwareErrorCode.AppNotInstalled;
          if (!isAppMissing) throw error;
        }
      }
    }
    return { identity: first, fingerprint: await fingerprintOf(first.chain, true) };
  }

  /** Saves a picked BLE endpoint; `identity` is set when its wallet was just checked. */
  private async _saveSelectedBleBinding(
    connectId: string,
    selectionRequestId: string,
    context: LedgerConnectionAttempt | undefined,
    operationId: string | undefined,
    signal: AbortSignal,
    identity?: Extract<WalletIdentity, { vendor: 'ledger' }>
  ): Promise<void> {
    try {
      const outcome = await requestSaveDeviceBinding(
        this.emitter,
        this._uiRegistry,
        {
          selectionRequestId,
          connection: { transport: 'ble', connectId },
          ...(identity ? { identity } : {}),
          extra: context?.extra,
          operationId,
        },
        signal
      );
      if (context) context.bindingSaved = outcome.saved;
      if (!outcome.saved) {
        // The device is connected; only the host's record is missing. Keep the
        // session and let the caller decide whether that matters.
        debugLog('[LedgerAdapter] BLE binding not persisted by host', {
          connectId,
          reason: outcome.reason,
        });
      }
    } catch (error) {
      await this._dropSession(connectId, signal);
      throw error;
    } finally {
      if (this._bindingSelectionRequestId === selectionRequestId) {
        this._bindingSelectionRequestId = undefined;
      }
    }
  }

  private async _dropSession(connectId: string, signal: AbortSignal): Promise<void> {
    const sessionId = this._sessions.get(connectId);
    this._sessions.delete(connectId);
    if (!sessionId) return;
    this._sessionTransports.delete(sessionId);
    const teardown = this._runConnectorTeardown(() => this.connector.disconnect(sessionId)).catch(
      () => undefined
    );
    if (!signal.aborted) await teardown;
  }

  /** Verify on the acquired session without re-entering the job queue. */
  private async _verifyDeviceFingerprintWithSession(
    sessionId: string,
    deviceId: string,
    chain: ChainForFingerprint
  ): Promise<IFingerprintVerifyResult> {
    if (!deviceId) return { success: true };

    const fingerprint = await this._computeChainFingerprint(chain, (method, params) =>
      this._callConnector(sessionId, method, params)
    );
    if (fingerprint === deviceId) {
      return { success: true };
    }
    return { success: false, expected: deviceId, actual: fingerprint };
  }

  /**
   * Compute the chain fingerprint via a caller-supplied call strategy.
   *
   * Chains with a native device-side identity primitive (BTC → BIP32 master
   * fingerprint) short-circuit at the top and return it verbatim, so the value
   * stays reusable for higher-level use (BIP380 descriptors, PSBT signing).
   *
   * All other chains derive a fixed-path address and run it through
   * `deriveDeviceFingerprint` to produce an opaque seed identifier.
   *
   * The two callers (`getChainFingerprint` / `_verifyDeviceFingerprintWithSession`)
   * differ only in the underlying call mechanism, which is injected as `callMethod`
   * to avoid queue deadlocks when running inside `connectorCall`.
   */
  private async _computeChainFingerprint(
    chain: ChainForFingerprint,
    callMethod: (method: string, params: unknown) => Promise<unknown>
  ): Promise<string> {
    // BTC: dedicated device call returns the BIP32 master fingerprint already
    // in the canonical 8-hex form — no further hashing.
    if (chain === 'btc') {
      const result = (await callMethod('btcGetMasterFingerprint', {})) as {
        masterFingerprint: string;
      };
      return result.masterFingerprint;
    }

    const path = CHAIN_FINGERPRINT_PATHS[chain];
    let address: string;
    if (chain === 'evm') {
      // Lowercase per deriveDeviceFingerprint's canonical-form contract.
      address = (
        (await callMethod('evmGetAddress', { path, showOnDevice: false })) as {
          address: string;
        }
      ).address.toLowerCase();
    } else if (chain === 'sol') {
      address = (
        (await callMethod('solGetAddress', { path, showOnDevice: false })) as {
          address: string;
        }
      ).address;
    } else if (chain === 'tron') {
      address = (
        (await callMethod('tronGetAddress', { path, showOnDevice: false })) as {
          address: string;
        }
      ).address;
    } else if (chain === 'zcash') {
      address = (
        (await callMethod('zcashGetShieldedAddress', { path, showOnDevice: false })) as {
          address: string;
        }
      ).address;
    } else {
      throw new Error(`Unsupported chain for fingerprint: ${chain as string}`);
    }

    return deriveDeviceFingerprint(address);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  // Mutex for ensureConnected — prevents concurrent calls from establishing duplicate connections
  private _connectingPromise: Promise<string> | null = null;

  /**
   * Operation owning the running job, so a mid-call UI request can name it.
   * Undefined at cold start when no operation owns the job.
   */
  private _activeOperationId(): string | undefined {
    return this._operations.findOperationIdByJobKey(this._jobQueue.getActiveJob()?.deviceId);
  }

  // Ledger WebUSB won't expose a locked device, so we can't auto-detect unlock.
  // The user must press Confirm after unlocking, which triggers a search retry.
  // If `signal` is provided, an abort cancels the pending UI request so the
  // registry slot is released and a stale RECEIVE_DEVICE_CONNECT won't land in
  // a future request.
  private async _waitForDeviceConnect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      LedgerAdapter._throwIfAborted(signal);
    }

    // Register the wait FIRST. A synchronous consumer that calls `uiResponse`
    // inside the emit handler would otherwise resolve before the registry
    // slot exists, and the response would be silently dropped (see
    // UiRequestRegistry.resolve early-return on missing entry).
    const operationId = this._activeOperationId();
    const waitPromise = this._uiRegistry.wait<{ confirmed: boolean }>(
      UI_REQUEST.REQUEST_DEVICE_CONNECT,
      { operationId }
    );

    this.emitter.emit(UI_REQUEST.REQUEST_DEVICE_CONNECT, {
      type: UI_REQUEST.REQUEST_DEVICE_CONNECT,
      payload: {
        vendor: 'ledger',
        reason: 'device-not-found',
        message: 'Please connect and unlock your Ledger device',
        operationId,
      },
    });

    let payload: { confirmed: boolean } | undefined;
    try {
      if (signal) {
        const onAbort = () => {
          this._uiRegistry.cancel(UI_REQUEST.REQUEST_DEVICE_CONNECT);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          payload = await waitPromise;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      } else {
        payload = await waitPromise;
      }
    } catch (err) {
      // External cancel (signal abort / jobQueue cancel) — app's atom may
      // still be set, so signal it to drop the dialog.
      this.emitter.emit(UI_REQUEST.CLOSE_UI_WINDOW, {
        type: UI_REQUEST.CLOSE_UI_WINDOW,
        payload: { operationId },
      });
      // Re-tag as UserAborted so upstream classifiers stop the batch.
      throw Object.assign(new Error('User cancelled Ledger connection'), {
        _tag: ERROR_TAG.UserAborted,
        code: HardwareErrorCode.UserAborted,
        cause: err,
      });
    }

    if (!payload?.confirmed) {
      throw Object.assign(new Error('User cancelled Ledger connection'), {
        _tag: ERROR_TAG.UserAborted,
        code: HardwareErrorCode.UserAborted,
      });
    }

    // BLE peripheral needs a moment to settle after user unlocks the device.
    // Without this delay, the immediate searchDevices() following Confirm
    // often returns 0, forcing another loop iteration.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 800);
    });
  }

  /**
   * Decide whether a BTC pubkey call needs `showOnDevice=true` because of
   * the BTC App's account-index policy, asking the user once per session.
   *
   * Returns the params to pass through (with `showOnDevice` possibly
   * promoted), or `null` if the user declined.
   */
  private async _gateBtcHighIndex(
    params: BtcGetPublicKeyParams,
    signal: AbortSignal
  ): Promise<BtcGetPublicKeyParams | null> {
    const accountIndex = btcAccountIndexFromPath(params.path);
    if (params.showOnDevice) return params;
    if (accountIndex === null || accountIndex < BTC_HIGH_INDEX_THRESHOLD) {
      return params;
    }
    if (this._btcHighIndexConfirmedThisSession) {
      return { ...params, showOnDevice: true };
    }
    const confirmed = await this._waitForBtcHighIndexConfirm(params.path, accountIndex, signal);
    if (!confirmed) return null;
    this._btcHighIndexConfirmedThisSession = true;
    return { ...params, showOnDevice: true };
  }

  private async _waitForBtcHighIndexConfirm(
    path: string,
    accountIndex: number,
    signal: AbortSignal
  ): Promise<boolean> {
    // Register the wait FIRST. A synchronous consumer that calls `uiResponse`
    // inside the emit handler would otherwise resolve before the registry
    // slot exists, and the response would be silently dropped (see
    // UiRequestRegistry.resolve early-return on missing entry).
    const operationId = this._activeOperationId();
    const waitPromise = this._uiRegistry.wait<{ confirmed: boolean }>(
      UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM,
      { operationId }
    );

    this.emitter.emit(UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM, {
      type: UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM,
      payload: {
        vendor: 'ledger',
        path,
        accountIndex,
        operationId,
      },
    });

    try {
      const payload = await this._awaitUiAnswer(
        UI_REQUEST.REQUEST_BTC_HIGH_INDEX_CONFIRM,
        waitPromise,
        signal
      );
      return !!payload?.confirmed;
    } catch (err) {
      this.emitter.emit(UI_REQUEST.CLOSE_UI_WINDOW, {
        type: UI_REQUEST.CLOSE_UI_WINDOW,
        payload: { operationId },
      });
      return false;
    }
  }

  /** A cancel of the job ends its open prompt, even when no operation names that prompt. */
  private async _awaitUiAnswer<T>(
    requestType: string,
    waitPromise: Promise<T>,
    signal: AbortSignal
  ): Promise<T> {
    const onAbort = () => this._uiRegistry.cancel(requestType);
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await waitPromise;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  // Ask the user whether to install a missing app (autoInstallApp flow).
  // Same register-then-emit ordering as the BTC high-index gate.
  private async _waitForInstallAppConfirm(appName: string, signal: AbortSignal): Promise<boolean> {
    const operationId = this._activeOperationId();
    const waitPromise = this._uiRegistry.wait<{ confirmed: boolean }>(
      UI_REQUEST.REQUEST_INSTALL_APP,
      { operationId }
    );

    this.emitter.emit(UI_REQUEST.REQUEST_INSTALL_APP, {
      type: UI_REQUEST.REQUEST_INSTALL_APP,
      payload: { vendor: 'ledger', appName, operationId },
    });

    try {
      const payload = await this._awaitUiAnswer(
        UI_REQUEST.REQUEST_INSTALL_APP,
        waitPromise,
        signal
      );
      return !!payload?.confirmed;
    } catch (err) {
      this.emitter.emit(UI_REQUEST.CLOSE_UI_WINDOW, {
        type: UI_REQUEST.CLOSE_UI_WINDOW,
        payload: { operationId },
      });
      return false;
    }
  }

  // Layer 1 entry. Caller signal only races the outer awaiter; the shared
  // `_doConnect` runs under its own internal controller so caller A's cancel
  // doesn't kill caller B's await.
  private async ensureConnected(
    connectId: string | undefined,
    signal: AbortSignal,
    allowUsbEphemeralFallback = false,
    preserveOperationId?: string,
    context?: LedgerConnectionAttempt
  ): Promise<string> {
    if (signal.aborted) LedgerAdapter._throwIfAborted(signal);
    // An empty business target still needs discovery. Check its child at _connectTarget.
    this._assertConnectorReady('connectDevice');

    // A failed BLE attempt must not block USB discovery on a combined connector.
    if (
      !this.connector.availableTransports?.includes('usb') &&
      this._isBleConnection() &&
      !connectId &&
      !allowUsbEphemeralFallback
    ) {
      throw Object.assign(new Error('Ledger BLE connectId is required.'), {
        code: HardwareErrorCode.DeviceNotFound,
      });
    }

    const canReuse = (id: string) => {
      const transport = this._sessionTransports.get(id);
      return (
        !transport ||
        (this._isTransportAllowed(transport) &&
          (!context?.supportedTransports || context.supportedTransports.includes(transport)))
      );
    };
    // An explicit miss must re-resolve that device, never fall back to another live session.
    if (connectId) {
      const id = this._sessions.get(connectId);
      if (id && canReuse(id)) return connectId;
    } else {
      const available = [...this._sessions].filter(([, id]) => canReuse(id));
      if (!this._isBleConnection() && available.length > 1) {
        throw Object.assign(
          new Error(
            'Ledger USB session invariant violated: more than one session is active. Please reconnect the device.'
          ),
          { code: HardwareErrorCode.DeviceOneDeviceOnly }
        );
      }
      if (available.length) return available[0][0];
    }

    if (!this._connectingPromise || this._doConnectAbortController?.signal.aborted) {
      const controller = new AbortController();
      this._doConnectAbortController = controller;
      const innerSignal = controller.signal;
      this._connectingPromise = (async () => {
        try {
          return await this._doConnect(
            innerSignal,
            connectId,
            allowUsbEphemeralFallback,
            preserveOperationId,
            context
          );
        } finally {
          if (this._doConnectAbortController === controller) {
            this._connectingPromise = null;
            this._doConnectAbortController = null;
            if (this._sessions.size === 0) this._activeConnectionType = undefined;
          }
        }
      })();
    }

    return this._abortable(signal, this._connectingPromise);
  }

  // Layer 1 main loop — the ONLY place in SDK that emits unlock dialog.
  // Bounded by MAX_DOCONNECT_CONFIRMS — after N Confirms with no progress,
  // throw DeviceNotFound so the user is kicked out of the loop.
  private async _doConnect(
    internalSignal: AbortSignal,
    targetConnectId?: string,
    allowUsbEphemeralFallback = false,
    preserveOperationId?: string,
    context?: LedgerConnectionAttempt
  ): Promise<string> {
    LedgerAdapter._throwIfAborted(internalSignal);
    if (
      this.connector.availableTransports?.includes('usb') &&
      this.connector.availableTransports.includes('ble')
    ) {
      this._activeConnectionType = 'usb';
      // The host's model table may rule USB out; discovery never opens a transport it excludes.
      const usbDevices =
        !this._isTransportAllowed('usb') ||
        (context?.supportedTransports && !context.supportedTransports.includes('usb'))
          ? []
          : await this._searchDevices({ transportType: 'usb' }, internalSignal);
      LedgerAdapter._throwIfAborted(internalSignal);
      const knownUsb = context?.knownConnections?.find(
        connection => connection.transport === 'usb'
      );
      const usbTarget =
        knownUsb?.transport === 'usb'
          ? knownUsb.connectId
          : usbDevices.find(device => device.connectId === targetConnectId)?.connectId;
      // A named target that is not on USB may only fall back to another USB Ledger when the call
      // checks the wallet; an unchecked call would otherwise derive on whichever one is plugged in.
      // App management derives nothing, so it may.
      if (
        usbDevices.length > 0 &&
        (usbTarget || !targetConnectId || allowUsbEphemeralFallback || context?.takesPluggedUsb)
      ) {
        return this._connectFirstOrSelect(
          usbDevices,
          usbTarget,
          allowUsbEphemeralFallback,
          preserveOperationId,
          context,
          internalSignal
        );
      }
      if (
        !this._isTransportAllowed('ble') ||
        (context?.supportedTransports && !context.supportedTransports.includes('ble'))
      ) {
        throw createHwkError({
          code: HardwareErrorCode.DeviceNotFound,
          message: 'This Ledger model has no Bluetooth transport; connect it over USB',
        });
      }
      this._activeConnectionType = 'ble';
      const knownBle = context?.knownConnections?.find(
        connection => connection.transport === 'ble'
      );
      if (knownBle?.transport === 'ble') {
        // A saved endpoint follows normal connect/error behavior, never a new binding picker.
        return this._connectDeviceOrThrow(knownBle.connectId, preserveOperationId, internalSignal);
      }
      // Keep the USB locator for USB recovery; BLE needs an explicit selection.
      const bleContext: LedgerConnectionAttempt = context ?? {};
      bleContext.allowBleSelection = true;
      bleContext.usbFallbackConnectId = usbTarget ?? targetConnectId;
      const bleDevices = await this._searchDevices({ transportType: 'ble' }, internalSignal);
      return this._connectFirstOrSelect(
        bleDevices,
        undefined,
        allowUsbEphemeralFallback,
        preserveOperationId,
        bleContext,
        internalSignal
      );
    }
    if (this._isBleConnection() && targetConnectId) {
      return this._connectDeviceOrThrow(targetConnectId, preserveOperationId, internalSignal);
    }

    let confirms = 0;
    while (!internalSignal.aborted) {
      // Tell consumers we're actively scanning. Re-emitted at every iteration
      // so the toast comes back after `_waitForDeviceConnect` closes its
      // dialog — the dialog overrides the searching toast while open, and
      // the next round needs an explicit signal to bring it back.
      this.emitter.emit('ui-event', {
        type: EConnectorInteraction.Searching,
        payload: { sessionId: '' },
      });
      let devices = await this._searchDevices(undefined, internalSignal);
      LedgerAdapter._throwIfAborted(internalSignal);

      // First scan empty? Retry — BLE state can be flaky right after a
      // PairingRefused / Disconnect / fresh app restart, and ble-plx scans
      // sometimes miss a device that's actually advertising. Worth a few
      // extra seconds before bothering the user with a dialog.
      if (devices.length === 0) {
        for (let i = 0; i < 3 && !internalSignal.aborted; i += 1) {
          await new Promise<void>(resolve => {
            setTimeout(resolve, DEVICE_CONNECT_RETRY_DELAY_MS);
          });
          LedgerAdapter._throwIfAborted(internalSignal);
          devices = await this._searchDevices(undefined, internalSignal);
          LedgerAdapter._throwIfAborted(internalSignal);
          if (devices.length > 0) break;
        }
      }

      if (devices.length > 0 || (this._isBleConnection() && allowUsbEphemeralFallback)) {
        try {
          return await this._connectFirstOrSelect(
            devices,
            targetConnectId,
            allowUsbEphemeralFallback,
            preserveOperationId,
            context,
            internalSignal
          );
        } catch (err) {
          // PairingFailure / DeviceMismatch / unclassified → throw out, no
          // Layer 1 retry. PairingRefused = user declined system pair prompt
          // / didn't confirm on device — edge case, let upstream surface it.
          // Locked / NotAdvertising / Disconnected stay as recoverable since
          // they often clear themselves between attempts.
          if (
            !isDeviceLockedError(err) &&
            !isDeviceNotAdvertisingError(err) &&
            !isDeviceDisconnectedError(err)
          ) {
            throw err;
          }
          this._discoveredDevices.clear();
          if (isDeviceDisconnectedError(err)) {
            try {
              this.connector.reset?.();
            } catch {
              // best-effort
            }
          }
        }
      }

      if (confirms >= LedgerAdapter.MAX_DOCONNECT_CONFIRMS) {
        throw Object.assign(
          new Error(
            'Device not connected after multiple attempts. Please ensure your Ledger is awake, unlocked, and in range, then try again.'
          ),
          { code: HardwareErrorCode.DeviceNotFound }
        );
      }

      await this._waitForDeviceConnect(internalSignal);
      confirms += 1;
    }
    LedgerAdapter._throwIfAborted(internalSignal);
    // Unreachable — _throwIfAborted always throws when aborted.
    throw new Error('_doConnect aborted');
  }

  private async _connectFirstOrSelect(
    devices: DeviceInfo[],
    targetConnectId: string | undefined,
    allowUsbEphemeralFallback: boolean,
    preserveOperationId: string | undefined,
    context: LedgerConnectionAttempt | undefined,
    signal: AbortSignal
  ): Promise<string> {
    LedgerAdapter._throwIfAborted(signal);
    if (targetConnectId) {
      const target = devices.find(
        d => d.connectId === targetConnectId || d.deviceId === targetConnectId
      );
      if (target) {
        return this._connectDeviceOrThrow(target.connectId, preserveOperationId, signal);
      }

      // Decision: a stale USB target + fresh search returning exactly one
      // Ledger is not proof that the sole Ledger is the original device. It
      // might be A after a replug (safe to recover), or B after A was unplugged
      // (wrong-device risk).
      //
      // We only take this recovery path when the business call supplied a
      // stable wallet fingerprint (`deviceId`) and did not opt out of
      // fingerprint checks. The connection is then provisional: the caller must
      // run `_verifyDeviceFingerprintWithSession` before sending the real APDU.
      // Calls without that identity check fail closed with DeviceNotFound so
      // the host can ask the user to reconnect/select again.
      if (!this._isBleConnection() && devices.length === 1 && allowUsbEphemeralFallback) {
        debugLog(
          `[LedgerAdapter] target ${targetConnectId} not in fresh enumeration; ` +
            `accepting sole USB device ${devices[0].connectId} for fingerprint-verified recovery`
        );
        return this._connectDeviceOrThrow(devices[0].connectId, preserveOperationId, signal);
      }

      if (!this._isBleConnection() || !allowUsbEphemeralFallback) {
        const err = Object.assign(new Error(`Target Ledger unavailable: ${targetConnectId}`), {
          code: HardwareErrorCode.DeviceNotFound,
        }) as Error & { _tag?: string };
        if (this._isBleConnection()) {
          err._tag = ERROR_TAG.DeviceNotAdvertising;
        }
        throw err;
      }
    }

    const requiresBleSelection = this._isBleConnection();
    if (requiresBleSelection && !allowUsbEphemeralFallback && !context?.allowBleSelection) {
      throw Object.assign(new Error('Ledger BLE connectId is required.'), {
        code: HardwareErrorCode.DeviceNotFound,
      });
    }

    if (requiresBleSelection && context?.allowDeviceSelection !== false) {
      const bindingSessionId = context?.bindingSessionId ?? this._uiRegistry.createRequestId();
      if (context) context.bindingSessionId = bindingSessionId;
      const allowUsbFallback =
        context?.bindingReason !== 'manual-rebind' &&
        this._isTransportAllowed('usb') &&
        Boolean(this.connector.availableTransports?.includes('usb')) &&
        (!context?.supportedTransports || context.supportedTransports.includes('usb'));
      const knownUsb = context?.knownConnections?.find(
        connection => connection.transport === 'usb'
      );
      const usbConnectId =
        knownUsb?.transport === 'usb'
          ? knownUsb.connectId
          : context?.usbFallbackConnectId ?? targetConnectId;
      const maySelectAnyUsb =
        allowUsbEphemeralFallback ||
        (!usbConnectId &&
          !context?.knownConnections?.some(connection => connection.transport !== 'qr'));
      const { device, requestId } = await requestBleDeviceSelection({
        emitter: this.emitter,
        registry: this._uiRegistry,
        signal,
        allowUsbFallback,
        scan: async () => {
          if (allowUsbFallback) {
            const usbDevices = await this._searchDevices({ transportType: 'usb' }, signal);
            const candidate =
              usbDevices.find(
                device => device.connectionType === 'usb' && device.connectId === usbConnectId
              ) ??
              (maySelectAnyUsb && usbDevices.length === 1 && usbDevices[0].connectionType === 'usb'
                ? usbDevices[0]
                : undefined);
            if (candidate) return [candidate];
          }
          return this._searchDevices({ transportType: 'ble', waitForAllTransports: true }, signal);
        },
        request: {
          devices,
          bindingSessionId,
          context: {
            kind: 'bind-connection',
            transport: 'ble',
            reason:
              context?.bindingReason ??
              (targetConnectId ? 'known-connection-unavailable' : 'missing-binding'),
          },
          extra: context?.extra,
          operationId: preserveOperationId,
        },
      });
      if (device.connectionType === 'usb') {
        // This is still discovery; the caller verifies the wallet before the business APDU.
        this._activeConnectionType = 'usb';
        if (context) context.selectedConnection = undefined;
        this._bindingSelectionRequestId = requestId;
        this._finishBleBinding('cancelled');
        return this._connectDeviceOrThrow(device.connectId, preserveOperationId, signal);
      }
      this._bindingSelectionRequestId = requestId;
      const connected = await this._connectDeviceOrThrow(
        device.connectId,
        preserveOperationId,
        signal
      );
      if (context) context.selectedConnection = { connectId: connected, requestId };
      if (context?.deferBindingSave) {
        context.pendingBinding = { connectId: connected, requestId };
      } else {
        await this._saveSelectedBleBinding(
          connected,
          requestId,
          context,
          preserveOperationId,
          signal
        );
      }
      return connected;
    }

    // An operation-first call has no preselected target. Let the host choose
    // from this scan generation, then connect only the returned candidate.
    if (devices.length > 0 && (devices.length > 1 || requiresBleSelection)) {
      if (
        context?.allowDeviceSelection === false ||
        !this.emitter.listenerCount(UI_REQUEST.REQUEST_SELECT_DEVICE)
      ) {
        throw createHwkError({
          code: HardwareErrorCode.DeviceNotFound,
          message: 'Select a Ledger device before continuing',
        });
      }
      const requestId = this._uiRegistry.createRequestId();
      const operationId = this._activeOperationId();
      const waitPromise = this._uiRegistry.wait<{ sdkConnectId: string }>(
        UI_REQUEST.REQUEST_SELECT_DEVICE,
        { requestId, operationId }
      );
      this.emitter.emit(UI_REQUEST.REQUEST_SELECT_DEVICE, {
        type: UI_REQUEST.REQUEST_SELECT_DEVICE,
        payload: {
          devices,
          requestId,
          operationId,
          context: requiresBleSelection
            ? {
                kind: 'bind-connection',
                transport: 'ble',
                reason: targetConnectId ? 'known-connection-unavailable' : 'missing-binding',
              }
            : { kind: 'select-device', transport: 'usb', reason: 'multiple-candidates' },
          extra: context?.extra,
        },
      });
      const { sdkConnectId } = await this._abortable(signal, waitPromise);
      LedgerAdapter._throwIfAborted(signal);
      const selected = devices.find(device => device.connectId === sdkConnectId);
      if (!selected) {
        throw Object.assign(new Error('Selected Ledger is no longer available'), {
          code: HardwareErrorCode.DeviceNotFound,
        });
      }
      if (context && requiresBleSelection)
        context.selectedConnection = { connectId: selected.connectId, requestId };
      return this._connectDeviceOrThrow(selected.connectId, preserveOperationId, signal);
    }

    if (devices.length !== 1) {
      throw Object.assign(new Error('Ledger device not found.'), {
        code: HardwareErrorCode.DeviceNotFound,
      });
    }

    return this._connectDeviceOrThrow(devices[0].connectId, preserveOperationId, signal);
  }

  private async _connectDeviceOrThrow(
    chosenConnectId: string,
    preserveOperationId?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const result = await this._connectTarget(chosenConnectId, preserveOperationId, signal);
    if (!result.success) {
      // _tag must survive — _doConnect's catch is _tag-based. params carry what the
      // app reads, such as the reason permission was denied.
      const payload = result.payload as {
        error: string;
        code: number;
        _tag?: string;
        params?: Record<string, unknown>;
      };
      const rethrow = Object.assign(new Error(payload.error), {
        code: payload.code,
        ...(payload.params ? { params: payload.params } : {}),
      }) as Error & { _tag?: string };
      if (payload._tag !== undefined) {
        rethrow._tag = payload._tag;
      }
      throw rethrow;
    }
    return result.payload;
  }

  /**
   * Unwrap a `ConnectorCallResult` back into the throw-based control flow this
   * class relies on. On failure, rehydrate a FLAT Error (lifting `params.*`
   * back to own-properties) so the downstream recovery predicates
   * (`isStuckAppStateError`, `isDeviceLockedError`, …) and `mapLedgerError`
   * (which read `err._tag` / `err.code` / `err.appName` / `err.originalError`)
   * keep working exactly as before — the Result shape is confined to the
   * connector boundary.
   */
  private _unwrapConnectorResult(result: ConnectorCallResult): unknown {
    if (result.success) return result.payload;
    throw rehydrateConnectorError(result.error);
  }

  /**
   * `connector.call` + result unwrap, optionally raced against an abort
   * signal. Returns the call payload or throws the rehydrated error. All
   * `this.connector.call` usage goes through here so the Result→throw seam
   * lives in one place.
   */
  private async _callConnector(
    sessionId: string,
    method: string,
    params: unknown,
    signal?: AbortSignal,
    businessCall = false
  ): Promise<unknown> {
    this._assertConnectorReady(method, { transport: this._sessionTransports.get(sessionId) });
    // Check before sending too: a listener may cancel synchronously (install
    // progress at 0), which must not still put the command on the wire.
    if (signal?.aborted) throw this._abortReason(signal);
    const releaseOperation = this._retainConnectorOperation(`call:${sessionId}`);
    let promise: ReturnType<IConnector['call']>;
    try {
      promise = this.connector.call(sessionId, method, params).finally(releaseOperation);
    } catch (error) {
      releaseOperation();
      throw error;
    }
    try {
      const result = signal ? await this._abortable(signal, promise) : await promise;
      return this._unwrapConnectorResult(result);
    } catch (error) {
      const reason = error as Partial<HwkError> | null;
      if (
        businessCall &&
        signal?.aborted &&
        error === signal.reason &&
        (reason?.code === HardwareErrorCode.OperationEnded ||
          reason?.code === HardwareErrorCode.DeviceDisconnected) &&
        reason.params?.reason === 'disconnect' &&
        !canReplayHardwareMethodAfterTransportFailure(method)
      ) {
        throw createHwkError({
          code: reason.code,
          message: `Ledger ${method} may have completed before the connection was lost`,
          params: operationMayHaveCompletedParams(method, reason.params),
          recovery: { scope: 'unknown' },
        });
      }
      throw error;
    }
  }

  private _assertConnectorReady(
    method: string,
    target?: { connectId?: string; transport?: ConnectionType }
  ): void {
    if (
      this._resetPromise ||
      this._pendingConnectorTeardowns > 0 ||
      (target?.connectId !== undefined && this._closingSessions.has(target.connectId)) ||
      (target &&
        [...this._closingSessions.values()].some(
          close => !target.transport || close.transport === target.transport
        )) ||
      this._unsettledConnectorOperations.size > 0
    ) {
      throw LedgerAdapter._createDeviceBusyError(method);
    }
  }

  private _waitForTeardowns(transport?: ConnectionType) {
    const pending = [...this._closingSessions.values()]
      .filter(close => !transport || close.transport === transport)
      .map(close => close.closed);
    return Promise.all([this._connectorTeardownTail, ...pending]);
  }

  private async _runConnectorTeardown(
    task: () => Promise<void>,
    interrupt?: { connectId: string; transport: HardwareConnectionTransport }
  ): Promise<void> {
    let releaseTail: () => void = () => undefined;
    const closed = new Promise<void>(resolve => {
      releaseTail = resolve;
    });
    try {
      if (interrupt) {
        // Register before disconnect can synchronously emit events or unblock pending I/O.
        this._closingSessions.set(interrupt.connectId, { transport: interrupt.transport, closed });
        return await task();
      }
      const previous = this._waitForTeardowns();
      this._connectorTeardownTail = previous.then(() => closed);
      this._pendingConnectorTeardowns += 1;
      await previous;
      // Cancellation is advisory. A full drain must also join outstanding raw requests.
      await this._waitForConnectorOperationsToDrain();
      await task();
    } finally {
      if (interrupt) this._closingSessions.delete(interrupt.connectId);
      else this._pendingConnectorTeardowns -= 1;
      releaseTail();
    }
  }

  private _waitForConnectorOperationsToDrain(): Promise<void> {
    if (this._unsettledConnectorOperations.size === 0) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this._connectorIdleWaiters.add(resolve);
    });
  }

  private _retainConnectorOperation(key: string): () => void {
    this._unsettledConnectorOperations.set(
      key,
      (this._unsettledConnectorOperations.get(key) ?? 0) + 1
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this._unsettledConnectorOperations.get(key) ?? 1) - 1;
      if (remaining > 0) {
        this._unsettledConnectorOperations.set(key, remaining);
      } else {
        this._unsettledConnectorOperations.delete(key);
      }
      if (this._unsettledConnectorOperations.size === 0) {
        for (const resolve of this._connectorIdleWaiters) resolve();
        this._connectorIdleWaiters.clear();
      }
    };
  }

  private async connectorCall(
    connectId: string,
    method: string,
    params: unknown,
    fingerprint?: ConnectorCallFingerprint,
    permissionDeviceId?: string,
    commonParams?: ICommonCallParams,
    installContext?: LedgerInstallAppContext
  ): Promise<unknown> {
    const positionalOperationId = isHardwareOperationId(connectId) ? connectId : undefined;
    if (
      positionalOperationId &&
      commonParams?.operationId &&
      positionalOperationId !== commonParams.operationId
    ) {
      throw createHwkError({
        code: HardwareErrorCode.InvalidParams,
        message: 'Conflicting Ledger operation ids',
        params: {
          positionalOperationId,
          commonOperationId: commonParams.operationId,
        },
      });
    }
    const operationId = commonParams?.operationId ?? positionalOperationId;
    const operation = operationId ? this._operations.resolve(operationId) : undefined;
    const releaseOperationRetention = operationId
      ? this._operations.retain(operationId)
      : undefined;
    const effectiveConnectId = operation?.connectId ?? connectId;
    // [REQ] / [RES] are the canonical request/response trace for any operation
    // that hits the device — chain methods, installApp, list*, firmware, etc.
    // Diagnostic / recovery debugLog lines below are NOT a duplicate: they log
    // what the SDK decides to do about an error, not the response itself.
    debugLog('[LedgerAdapter][REQ]', {
      method,
      connectId: effectiveConnectId || '(empty)',
      params: summarizeForLog(params, { method }),
    });

    // Queue is global serial; deviceId is just a label for inspection / cancellation.
    const queueKey = ledgerQueueKey({ operationId, connectId: effectiveConnectId });

    try {
      const result = await this._jobQueue.enqueue(
        queueKey,
        async signal => {
          if (operationId) this._activeOperationJobs.add(operationId);
          try {
            return await this._runConnectorCall(
              effectiveConnectId,
              method,
              params,
              signal,
              fingerprint,
              permissionDeviceId,
              commonParams,
              installContext ?? {},
              operationId
            );
          } catch (error) {
            const status = signal.aborted ? 'cancelled' : 'failed';
            // An all-network item shares its pick with the rest of the bundle: a
            // later item can still pass the wallet check and save it, and the
            // bundle drops it if it ends unchecked.
            const bundleConnectId = installContext?.connection?.connectId;
            let keptBundlePick = false;
            // The call ended before its pick passed the wallet check; the next
            // call asks for a device again rather than reusing an unchecked one.
            for (const [pickedConnectId, owner] of this._pendingPickBindings) {
              if (pickedConnectId === bundleConnectId) {
                keptBundlePick = true;
              } else {
                this._pendingPickBindings.delete(pickedConnectId);
                this._discardPendingBinding(owner, status);
                await this._dropSession(pickedConnectId, signal);
              }
            }
            if (!keptBundlePick) this._finishBleBinding(status);
            throw error;
          } finally {
            this._activeJobConnection = undefined;
            if (operationId) {
              this._activeOperationJobs.delete(operationId);
              if (this._pendingOperationDisconnects.delete(operationId)) {
                await this._releaseLostOperationConnection(operationId);
              }
            }
          }
        },
        {
          label: method,
          rejectIfBusy: true,
          busyError: LedgerAdapter._createDeviceBusyError(method),
        }
      );
      debugLog('[LedgerAdapter][RES]', {
        method,
        success: true,
        payload: summarizeForLog(result, { method, role: 'result' }),
      });
      return result;
    } catch (err) {
      const e = err as Record<string, unknown> | null | undefined;
      debugLog('[LedgerAdapter][RES]', {
        method,
        success: false,
        error: {
          message: e?.message,
          _tag: e?._tag,
          code: e?.code ?? e?.errorCode,
        },
      });
      throw err;
    } finally {
      releaseOperationRetention?.();
    }
  }

  /** Hermes/RN polyfills don't always populate signal.reason; fall back. */
  private _abortReason(signal: AbortSignal): unknown {
    return (
      (signal as AbortSignal & { reason?: unknown }).reason ??
      this._lastCancelReason ??
      new Error('Aborted')
    );
  }

  /**
   * Race a promise against an abort signal. On abort, rejects with
   * signal.reason → instance _lastCancelReason → generic Error('Aborted').
   */
  private _abortable<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
    const getAbortReason = () => this._abortReason(signal);

    if (signal.aborted) {
      void promise.catch(() => undefined);
      return Promise.reject(getAbortReason());
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(getAbortReason());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  /** Throw an AbortError if signal is already aborted. */
  private static _throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw (signal as AbortSignal & { reason?: unknown }).reason ?? new Error('Aborted');
    }
  }

  /** Actual work done under the job queue — connection, fingerprint, call, and recovery. */
  private async _runConnectorCall(
    connectId: string,
    method: string,
    params: unknown,
    signal: AbortSignal,
    fingerprint?: ConnectorCallFingerprint,
    permissionDeviceId?: string,
    commonParams?: ICommonCallParams,
    installContext?: LedgerInstallAppContext,
    operationId?: string,
    lockedRetryBudget = LedgerAdapter.MAX_BUSINESS_RETRY_BUDGET
  ): Promise<unknown> {
    LedgerAdapter._throwIfAborted(signal);
    const resolvesAppManagementTransport =
      APP_MANAGEMENT_METHODS.has(method) &&
      this.connector.availableTransports?.includes('usb') &&
      this.connector.availableTransports.includes('ble');
    // A stale BLE endpoint may resolve to USB for app management. Discovery and connection
    // request their own permissions; authorize the resolved session before the actual call.
    if (!operationId && !resolvesAppManagementTransport) {
      await this._ensureDevicePermission(
        connectId,
        permissionDeviceId ?? fingerprint?.deviceId,
        signal,
        this._permissionTransport(commonParams)
      );
    }
    LedgerAdapter._throwIfAborted(signal);
    let effectiveParams = params;
    if (method === 'btcGetPublicKey') {
      const gatedParams = await this._gateBtcHighIndex(params as BtcGetPublicKeyParams, signal);
      if (gatedParams === null) {
        throw Object.assign(new Error('User cancelled BTC high-index confirmation'), {
          _tag: ERROR_TAG.UserAborted,
          code: HardwareErrorCode.UserAborted,
        });
      }
      effectiveParams = gatedParams;
    }

    const allowUsbEphemeralFallback = !!fingerprint?.deviceId && !fingerprint.skipFingerprint;
    let businessCallStarted = false;

    const selectedBleTarget =
      connectId && this._isTransportAllowed('ble')
        ? this._selectedBleReconnectTargets.get(connectId)
        : undefined;
    const knownTransport = this._isBleConnection() ? 'ble' : 'usb';
    const hintedConnectId = commonParams?.knownConnections?.find(
      connection => connection.transport === knownTransport
    );
    const inputConnectId =
      hintedConnectId && hintedConnectId.transport !== 'qr' ? hintedConnectId.connectId : connectId;
    const preferredConnectId =
      fingerprint &&
      !fingerprint.skipFingerprint &&
      selectedBleTarget?.chain === fingerprint.chain &&
      selectedBleTarget.fingerprint === fingerprint.deviceId
        ? selectedBleTarget.connectId
        : inputConnectId;
    const checksWallet = Boolean(
      fingerprint && !fingerprint.skipFingerprint && fingerprint.deviceId
    );
    // A wallet-checked call saves a fresh BLE pick only once the check passes.
    const connectionAttempt: LedgerConnectionAttempt = {
      ...commonParams,
      deferBindingSave: checksWallet,
      ...(APP_MANAGEMENT_METHODS.has(method) ? { takesPluggedUsb: true } : {}),
    };
    const bundleConnection = installContext?.connection;
    if (
      bundleConnection &&
      this._sessions.get(bundleConnection.connectId) !== bundleConnection.sessionId
    ) {
      throw createHwkError({
        code: HardwareErrorCode.DeviceDisconnected,
        message: 'Ledger all-network connection ended',
      });
    }
    // Wrap ensureConnected in _abortable so an abort during device discovery /
    // user-connect UI wait rejects this caller immediately. The underlying
    // _doConnect / _connectingPromise is shared across callers and continues
    // running — other concurrent callers aren't affected.
    const resolvedConnectId = operationId
      ? this._operations.resolve(operationId).connectId
      : bundleConnection?.connectId ??
        (await this.ensureConnected(
          preferredConnectId,
          signal,
          allowUsbEphemeralFallback,
          undefined,
          connectionAttempt
        ));
    const walletCheck = installContext?.walletCheck;
    if (
      walletCheck &&
      !checksWallet &&
      (walletCheck.verified === false || (walletCheck.expected && !walletCheck.verified))
    ) {
      throw createHwkError({
        code: HardwareErrorCode.DeviceMismatch,
        message:
          'Ledger wallet is not verified on this connection; refusing to derive an unverifiable address',
      });
    }
    const sessionId = this._sessions.get(resolvedConnectId);
    if (sessionId && installContext && !installContext.connection) {
      installContext.connection = { connectId: resolvedConnectId, sessionId };
    }
    if (!sessionId) {
      if (operationId) {
        this._operations.end(operationId, 'disconnect');
        throw createHwkError({
          code: HardwareErrorCode.OperationEnded,
          message: 'Ledger operation connection is no longer active',
          params: { operationId, reason: 'disconnect' },
        });
      }
      throw Object.assign(new Error('Auto-connect succeeded but no session found'), {
        _tag: ERROR_TAG.DeviceSessionNotFound,
      });
    }

    const transport = this._sessionTransports.get(sessionId);
    this._activeJobConnection = { connectId: resolvedConnectId, transport };
    if (!operationId && resolvesAppManagementTransport) {
      await this._ensureDevicePermission(
        resolvedConnectId,
        permissionDeviceId ?? fingerprint?.deviceId,
        signal,
        transport && (isLedgerBleConnectionType(transport) ? 'ble' : 'hid')
      );
      LedgerAdapter._throwIfAborted(signal);
      if (transport) this._assertTransportAllowed(transport);
    }

    // Fingerprint verification inside the session — atomic with the actual call
    try {
      // Fingerprint verification lives inside the same try/catch as the main
      // call so that transport-level errors raised by `_computeChainFingerprint`
      // (e.g. "Device communication interrupted") flow through the recovery
      // path below — clearing session + resetting connector. Without this,
      // a stuck DMK transport during fingerprint check leaks the dead
      // session to subsequent retries (they keep using the same broken
      // sessionId until the user replugs).
      const isBleSession = transport === 'ble';
      if (!operationId && connectionAttempt.pendingBinding) {
        this._pendingPickBindings.set(resolvedConnectId, connectionAttempt);
      }
      const bindingOwner = operationId
        ? this._pendingOperationBindings.get(operationId)
        : this._pendingPickBindings.get(resolvedConnectId);
      const pendingBinding =
        bindingOwner?.pendingBinding?.connectId === resolvedConnectId
          ? bindingOwner.pendingBinding
          : undefined;
      if (fingerprint && checksWallet) {
        const fp = await this._abortable(
          signal,
          this._verifyDeviceFingerprintWithSession(
            sessionId,
            fingerprint.deviceId,
            fingerprint.chain
          )
        );
        if (!fp.success) {
          if (pendingBinding) {
            // A fresh pick holding another wallet is neither saved nor reused.
            this._discardPendingBinding(bindingOwner, 'failed');
            this._pendingPickBindings.delete(resolvedConnectId);
          }
          // An operation proven to hold another wallet ends, so a later call on it cannot run
          // unchecked against that wallet. Without an operation the handler below drops it.
          if (operationId) {
            this._pendingOperationBindings.delete(operationId);
            this._operations.end(operationId, 'explicit');
            await this._dropSession(resolvedConnectId, signal);
          }
          throw Object.assign(new Error(formatDeviceMismatchError(fp.expected, fp.actual)), {
            code: HardwareErrorCode.DeviceMismatch,
          });
        }
        if (walletCheck) walletCheck.verified = true;
      }
      if (pendingBinding && bindingOwner) {
        bindingOwner.pendingBinding = undefined;
        if (operationId) this._pendingOperationBindings.delete(operationId);
        else this._pendingPickBindings.delete(resolvedConnectId);
        await this._saveSelectedBleBinding(
          pendingBinding.connectId,
          pendingBinding.requestId,
          bindingOwner,
          operationId,
          signal,
          fingerprint && checksWallet
            ? {
                vendor: 'ledger',
                type: 'chainFingerprint',
                chain: fingerprint.chain,
                value: fingerprint.deviceId,
              }
            : undefined
        );
      }
      if (
        fingerprint &&
        !fingerprint.skipFingerprint &&
        fingerprint.deviceId &&
        !operationId &&
        isBleSession &&
        connectionAttempt.selectedConnection?.connectId === resolvedConnectId
      ) {
        this._selectedBleReconnectTargets.set(connectId, {
          connectId: resolvedConnectId,
          chain: fingerprint.chain,
          fingerprint: fingerprint.deviceId,
        });
      }
      businessCallStarted = true;
      const result = await this._callConnector(sessionId, method, effectiveParams, signal, true);
      if (walletCheck) walletCheck.derived = true;
      return result;
    } catch (err) {
      // If the abort fired, surface it directly — skip recovery paths.
      if (signal.aborted) throw err;
      // Once a session is acquired, a lost connection ends even a one-shot call.
      // Never rediscover/rebind and replay it on a fresh USB/BLE session.
      if (isLostConnectionError(err)) {
        this._discoveredDevices.delete(resolvedConnectId);
        if (operationId) await this._releaseLostOperationConnection(operationId);
        else {
          this._sessions.delete(resolvedConnectId);
          await this.connector.disconnect(sessionId).catch(() => undefined);
        }
        const ambiguous =
          businessCallStarted && !canReplayHardwareMethodAfterTransportFailure(method);
        const interactionParams = operationId ? { operationId, reason: 'disconnect' } : undefined;
        throw createHwkError({
          code: operationId ? HardwareErrorCode.OperationEnded : mapLedgerError(err).code,
          message: 'Ledger operation connection was lost; start a new operation',
          params: ambiguous
            ? operationMayHaveCompletedParams(method, { operationId })
            : interactionParams,
          recovery: ambiguous ? { scope: 'unknown' } : undefined,
        });
      }
      const errObj = err as Record<string, unknown> | null | undefined;
      debugLog('[LedgerAdapter] connectorCall error:', method, {
        message: errObj?.message,
        _tag: errObj?._tag,
        errorCode: errObj?.errorCode,
        statusCode: errObj?.statusCode,
        isDisconnected: isDeviceDisconnectedError(err),
        isLocked: isDeviceLockedError(err),
        isNotAdvertising: isDeviceNotAdvertisingError(err),
        isStuckApp: isStuckAppStateError(err),
      });

      const assertSessionCurrent = (message: string): void => {
        if (this._sessions.get(resolvedConnectId) === sessionId) return;
        throw createHwkError({
          code: operationId
            ? HardwareErrorCode.OperationEnded
            : HardwareErrorCode.DeviceDisconnected,
          message,
        });
      };

      // DeviceLocked means the APDU was rejected before execution: keep the
      // session, ask to unlock, and retry within budget without reconnecting.
      if (
        (isDeviceLockedError(err) || errObj?.code === HardwareErrorCode.DeviceLocked) &&
        lockedRetryBudget > 0
      ) {
        await this._waitForDeviceConnect(signal);
        assertSessionCurrent('Ledger connection ended while waiting for unlock');
        // An unlock may open another seed (a second PIN) than the bundle's earlier results, so
        // the wallet is unproven again. Before any result there is nothing to differ from.
        if (walletCheck?.derived) walletCheck.verified = false;
        return this._runConnectorCall(
          resolvedConnectId,
          method,
          effectiveParams,
          signal,
          fingerprint,
          permissionDeviceId,
          commonParams,
          installContext,
          operationId,
          lockedRetryBudget - 1
        );
      }

      if (businessCallStarted && isStuckAppStateError(err)) {
        await this._sleepAbortable(LedgerAdapter.STUCK_APP_RETRY_DELAY_MS, signal);
        assertSessionCurrent('Ledger connection ended during the app transition');
        try {
          const retried = await this._callConnector(
            sessionId,
            method,
            effectiveParams,
            signal,
            true
          );
          if (walletCheck) walletCheck.derived = true;
          return retried;
        } catch (retryErr) {
          if (isStuckAppStateError(retryErr)) throw err;
          if (isLostConnectionError(retryErr)) {
            if (operationId) await this._releaseLostOperationConnection(operationId);
            else {
              this._sessions.delete(resolvedConnectId);
              this._discoveredDevices.delete(resolvedConnectId);
              await this.connector.disconnect(sessionId).catch(() => undefined);
            }
            const ambiguous = !canReplayHardwareMethodAfterTransportFailure(method);
            throw createHwkError({
              code: operationId ? HardwareErrorCode.OperationEnded : mapLedgerError(retryErr).code,
              message: `Ledger ${method} may have completed before the connection was lost`,
              params: ambiguous
                ? operationMayHaveCompletedParams(method, { operationId, reason: 'disconnect' })
                : { operationId, reason: 'disconnect' },
              recovery: ambiguous ? { scope: 'unknown' } : undefined,
            });
          }
          throw retryErr;
        }
      }

      if (!operationId && errObj?.code === HardwareErrorCode.DeviceMismatch) {
        this._sessions.delete(resolvedConnectId);
        this._sessionTransports.delete(sessionId);
        this._discoveredDevices.delete(resolvedConnectId);
        await this.connector.disconnect(sessionId).catch(() => undefined);
        throw err;
      }

      // Auto-install: required app missing + caller opted in via commonParams.
      // Ask the user, install (DMK returns to dashboard then installs, streaming
      // AppInstallProgress ui-events), then retry the original op once. The
      // install runs as a direct connector call within THIS queue slot — going
      // through the public installApp/connectorCall would re-enter the serial
      // job queue and reject as busy.
      const autoInstallApp = commonParams?.autoInstallApp ?? this._defaultAutoInstallApp;
      const isAppMissing =
        isAppNotInstalledError(err) ||
        (err as { code?: number })?.code === HardwareErrorCode.AppNotInstalled;
      if (autoInstallApp && isAppMissing) {
        if (installContext?.deviceOutOfMemoryError) {
          throw installContext.deviceOutOfMemoryError;
        }
        const appName = (err as { appName?: string })?.appName ?? mapLedgerError(err).appName;
        if (appName) {
          // Loop guard: if installApp already resolved once this bundle but
          // the app is STILL missing, DMK is lying about success. Don't
          // re-prompt — surface a clear failure so the bundle moves on.
          if (installContext?.installAttemptedAppNames?.has(appName)) {
            throw createHwkError({
              code: HardwareErrorCode.AppNotInstalled,
              message: `${appName} install reported success but the app is still missing on device`,
              _tag: ERROR_TAG.AppInstallVerifyFailed,
              appName,
            });
          }
          assertSessionCurrent('Ledger connection ended before install confirmation');
          const confirmed = await this._waitForInstallAppConfirm(appName, signal);
          if (!confirmed) {
            throw createHwkError({
              code: HardwareErrorCode.UserAborted,
              message: `User declined to install ${appName}`,
              _tag: ERROR_TAG.UserAborted,
              appName,
            });
          }
          // Emit progress 0 immediately so the confirm dialog morphs into the
          // "installing" view with no blank gap — DMK's setup (go-to-dashboard,
          // metadata, build plan, secure channel) can take several seconds
          // before the first real progress arrives.
          this.emitter.emit('ui-event', {
            type: EConnectorInteraction.AppInstallProgress,
            payload: { connectId: resolvedConnectId, appName, progress: 0 },
          });
          try {
            assertSessionCurrent('Ledger connection ended before installation');
            await this._callConnector(sessionId, 'installApp', { appName }, signal, true);
          } catch (installErr) {
            if (mapLedgerError(installErr).code === HardwareErrorCode.DeviceOutOfMemory) {
              if (installContext) {
                installContext.deviceOutOfMemoryError = installErr as Error;
              }
            }
            throw installErr;
          }
          if (installContext) {
            installContext.installAttemptedAppNames =
              installContext.installAttemptedAppNames ?? new Set();
            installContext.installAttemptedAppNames.add(appName);
          }
          // Close the install UI before retrying so the retried operation's own
          // device prompts (e.g. confirm-on-device) render normally instead of
          // being absorbed by the install dialog.
          this.emitter.emit(UI_REQUEST.CLOSE_UI_WINDOW, {
            type: UI_REQUEST.CLOSE_UI_WINDOW,
            payload: { operationId },
          });
          return await this._runConnectorCall(
            resolvedConnectId,
            method,
            effectiveParams,
            signal,
            fingerprint,
            permissionDeviceId,
            commonParams,
            installContext,
            operationId
          );
        }
      }

      // Business errors (BlindSigning, AppStuck, etc.) propagate untouched.
      throw err;
    }
  }

  private _sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject((signal.reason as Error | undefined) ?? new Error('Aborted'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject((signal.reason as Error | undefined) ?? new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private _assertTransportAllowed(transport: HardwareConnectionTransport): void {
    if (!this._isTransportAllowed(transport)) {
      throw createHwkError({
        code: HardwareErrorCode.TransportNotAvailable,
        message: 'Ledger transport is not available',
      });
    }
  }

  private _permissionTransport(context?: IHardwareConnectionContext): TransportType {
    const allowed = this.getAvailableTransports().filter(
      type =>
        !context?.supportedTransports ||
        context.supportedTransports.includes(type === 'ble' ? 'ble' : 'usb')
    );
    if (!allowed.length) {
      throw createHwkError({
        code: HardwareErrorCode.TransportNotAvailable,
        message: 'Ledger transport is not available',
      });
    }
    const preferred = this.activeTransport;
    return preferred && allowed.includes(preferred) ? preferred : allowed[0];
  }

  /**
   * Ensure OS-level Bluetooth/USB permission; times out after 60s if the host never
   * replies. Without connectId the request is environment-level, else device-level.
   */
  private async _ensureDevicePermission(
    connectId?: string,
    deviceId?: string,
    signal?: AbortSignal,
    transportOverride?: TransportType
  ): Promise<void> {
    if (signal?.aborted) {
      LedgerAdapter._throwIfAborted(signal);
    }
    const transportType = transportOverride ?? this._permissionTransport();
    // Explicit BLE requests can ask the host to turn Bluetooth on.
    if (transportType === 'hid') this._assertTransportAllowed('usb');

    // Register the wait before emitting: a synchronous listener that replies
    // immediately (e.g. in tests or a same-process consumer) would otherwise
    // resolve before any pending entry exists and the response would drop.
    const operationId = this._activeOperationId();
    const waitPromise = this._uiRegistry.wait<DevicePermissionResponse>(
      UI_REQUEST.REQUEST_DEVICE_PERMISSION,
      { timeoutMs: 60_000, operationId }
    );

    this.emitter.emit(UI_REQUEST.REQUEST_DEVICE_PERMISSION, {
      type: UI_REQUEST.REQUEST_DEVICE_PERMISSION,
      payload: { transportType, connectId, deviceId, operationId },
    });

    let response: DevicePermissionResponse;
    const onAbort = () => {
      this._uiRegistry.cancel(UI_REQUEST.REQUEST_DEVICE_PERMISSION);
    };
    try {
      signal?.addEventListener('abort', onAbort, { once: true });
      response = await waitPromise;
    } catch (err) {
      if (signal?.aborted) {
        LedgerAdapter._throwIfAborted(signal);
      }
      // Defensive: same-type re-fire of REQUEST_DEVICE_PERMISSION could
      // preempt this wait. Surface as UserAborted so upstream classifiers
      // stop the batch cleanly instead of bubbling an unmapped tag.
      if ((err as { _tag?: string })?._tag === UI_REQUEST_PREEMPTED_TAG) {
        this.emitter.emit(UI_REQUEST.CLOSE_UI_WINDOW, {
          type: UI_REQUEST.CLOSE_UI_WINDOW,
          payload: { operationId },
        });
        throw Object.assign(new Error('Device permission request superseded'), {
          _tag: ERROR_TAG.UserAborted,
          code: HardwareErrorCode.UserAborted,
          cause: err,
        });
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }

    const { granted, reason, message } = response;

    if (!granted) {
      // Where Trezor and the BLE host put it, so the host reads one field everywhere.
      throw createHwkError({
        code: HardwareErrorCode.DevicePermissionDenied,
        message: message ?? 'Device permission denied',
        ...(reason ? { params: { permissionDeniedReason: reason } } : {}),
      });
    }
  }

  /**
   * Convert a thrown error to a Response failure.
   * Uses mapLedgerError to parse Ledger DMK error codes into HardwareErrorCode values.
   */
  private errorToFailure<T>(err: unknown): Response<T> {
    debugError('[LedgerAdapter] error:', err);

    // Preserve `_tag` so SDK classifiers survive the Failure round-trip.
    const tag = err && typeof err === 'object' ? (err as { _tag?: string })._tag : undefined;

    // If the error carries an explicit HardwareErrorCode (e.g. validation errors
    // thrown by connector chain methods), use it directly.
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      typeof (err as { code: unknown }).code === 'number'
    ) {
      const e = err as {
        code: number;
        message?: string;
        appName?: string;
        params?: Record<string, unknown>;
        recovery?: unknown;
      };
      return ledgerFailure(
        e.code,
        e.message ?? 'Unknown error',
        e.appName,
        tag,
        e.params,
        undefined,
        isHwkRecoveryHint(e.recovery) ? e.recovery : undefined
      );
    }

    const mapped = mapLedgerError(err);

    // DeviceLocked is handled by connectorCall retry logic (_waitForDeviceConnect).
    // Do not emit UI events here: it would show UI and return an error simultaneously.

    return ledgerFailure(mapped.code, mapped.message, mapped.appName, tag);
  }

  // ---------------------------------------------------------------------------
  // Event translation
  // ---------------------------------------------------------------------------

  private deviceConnectHandler = (data: { device: ConnectorDevice }): void => {
    const deviceInfo = this.connectorDeviceToDeviceInfo(data.device);
    this._discoveredDevices.set(deviceInfo.connectId, deviceInfo);
    // Clear any stale session for this connectId so ensureConnected() does a fresh connect.
    // This handles the case where the connector reconnected internally (e.g. TRON app switch).
    this._sessions.delete(deviceInfo.connectId);
    this.emitter.emit(DEVICE.CONNECT, {
      type: DEVICE.CONNECT,
      payload: deviceInfo,
    });
  };

  private deviceDisconnectHandler = (data: { connectId: string }): void => {
    // App switches can disconnect during installation. Only dismiss a pending confirmation.
    if (this._activeJobConnection?.connectId === data.connectId) {
      this._uiRegistry.cancel(UI_REQUEST.REQUEST_INSTALL_APP);
    }
    const activeOperation = this._operations.findActiveByConnectionKey(data.connectId);
    if (activeOperation && this._activeOperationJobs.has(activeOperation.operationId)) {
      this._pendingOperationDisconnects.add(activeOperation.operationId);
    } else {
      this._operations.endByConnectionKey(data.connectId, 'disconnect');
    }
    this._discoveredDevices.delete(data.connectId);
    this._sessions.delete(data.connectId);
    this.emitter.emit(DEVICE.DISCONNECT, {
      type: DEVICE.DISCONNECT,
      payload: { connectId: data.connectId },
    });
  };

  // Forward connector `ui-event` to the public hw.emitter so consumers only
  // need to subscribe in one place. The AppInstallProgress variant re-keys
  // sessionId to connectId via `_sessions`, and drops if no mapping exists.
  private uiEventForwarder = (event: ConnectorUiEvent): void => {
    const operationId = this._activeOperationId();
    if (event.type === EConnectorInteraction.AppInstallProgress) {
      let connectId: string | undefined;
      for (const [cid, sid] of this._sessions) {
        if (sid === event.payload.sessionId) {
          connectId = cid;
          break;
        }
      }
      if (!connectId) {
        debugLog(
          '[LedgerAdapter] dropping AppInstallProgress: no connectId for sessionId',
          event.payload.sessionId
        );
        return;
      }
      const { appName, progress } = event.payload;
      const key = `${connectId}:${appName}`;
      // Reset baseline on app/device switch, and after the prior stream
      // finished, so the next install of the same app emits intermediate
      // frames instead of staying stuck at the final 1.0 baseline.
      if (this._installProgressLastKey !== key || this._installProgressLastEmittedValue >= 1) {
        this._installProgressLastEmittedValue = -Infinity;
        this._installProgressLastKey = key;
      }
      const delta = progress - this._installProgressLastEmittedValue;
      if (delta < LedgerAdapter.APP_INSTALL_PROGRESS_MIN_DELTA && progress < 1) {
        return;
      }
      this._installProgressLastEmittedValue = progress;
      this.emitter.emit('ui-event', {
        type: EConnectorInteraction.AppInstallProgress,
        ...(operationId ? { operationId } : {}),
        payload: {
          connectId,
          appName,
          progress,
        },
      });
      return;
    }
    this.emitter.emit('ui-event', operationId ? { ...event, operationId } : event);
  };

  private registerEventListeners(): void {
    this.connector.on('device-connect', this.deviceConnectHandler);
    this.connector.on('device-disconnect', this.deviceDisconnectHandler);
    this.connector.on('ui-event', this.uiEventForwarder);
  }

  private unregisterEventListeners(): void {
    this.connector.off('device-connect', this.deviceConnectHandler);
    this.connector.off('device-disconnect', this.deviceDisconnectHandler);
    this.connector.off('ui-event', this.uiEventForwarder);
  }

  // ---------------------------------------------------------------------------
  // Device info mapping
  // ---------------------------------------------------------------------------

  private connectorDeviceToDeviceInfo(device: ConnectorDevice): DeviceInfo {
    return {
      vendor: 'ledger',
      model: device.model ?? 'unknown',
      modelName: device.modelName,
      firmwareVersion: '',
      deviceId: device.deviceId,
      connectId: device.connectId,
      label: device.name,
      connectionType: device.connectionType ?? this.connector.connectionType,
      rssi: device.rssi,
      isConnectable: device.isConnectable,
      serialNumber: device.serialNumber,
      capabilities: device.capabilities,
    };
  }
}
