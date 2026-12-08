import semver from 'semver';
import EventEmitter from 'events';
import {
  DeviceSessionPinType,
  type LowlevelTransportSharedPlugin,
  type OneKeyDeviceInfo,
  type ProtocolType,
  TRANSPORT_EVENT,
  type TransportDeviceDisconnectEvent,
  isProtocolV2LinkDisabledError,
} from '@onekeyfe/hd-transport';
import {
  EDeviceType,
  ERRORS,
  ERROR_CODES_REQUIRE_DISCONNECT,
  ERROR_CODES_REQUIRE_RELEASE,
  HardwareError,
  HardwareErrorCode,
  createDefectiveFirmwareError,
  createDeferred,
  createDeprecatedHardwareError,
  createDeviceNotSupportMethodError,
  createNeedUpgradeFirmwareHardwareError,
  createNewFirmwareForceUpdateHardwareError,
  createNewFirmwareUnReleaseHardwareError,
} from '@onekeyfe/hd-shared';

import { getOwnedUsbDeviceIdentity } from '../api/SearchDevices';
import { LoggerNames, enableLog, getLogger, setLoggerPostMessage, wait } from '../utils';
import {
  findDefectiveBatchDevice,
  getDefectiveDeviceInfo,
} from '../utils/findDefectiveBatchDevice';
import {
  cleanupSdkInstance,
  completeRequestContext,
  createRequestContext,
  createSdkTracingContext,
  formatRequestContext,
  generateInstanceId,
  getActiveRequestsByDeviceInstance,
  updateRequestContext,
} from '../utils/tracing';
import { Device, USER_CANCEL_ACTION_TIMEOUT_MS } from '../device/Device';
import { checkLiveDeviceId } from '../device/deviceIdentity';
import { DeviceList } from '../device/DeviceList';
import { DevicePool } from '../device/DevicePool';
import { PollingStateManager } from './PollingStateManager';
import { findMethod } from '../api/utils';
import { DataManager } from '../data-manager';
import { isBleCommType } from '../data-manager/activeCommType';
import { UI_REQUEST as UI_REQUEST_CONST } from '../constants/ui-request';
import {
  CORE_EVENT,
  DEVICE,
  IFRAME,
  UI_REQUEST,
  UI_RESPONSE,
  createDeviceMessage,
  createErrorMessage,
  createResponseMessage,
  createUiMessage,
  formatLogMethodLabel,
  getLogBlockLabel,
  getSafeLogPayload,
  getSafeLogTask,
} from '../events';
import TransportManager from '../data-manager/TransportManager';
import DeviceConnector from '../device/DeviceConnector';
import RequestQueue from './RequestQueue';
import { consumeUiPromise, findUiPromiseForResponse, rejectUiPromises } from './uiPromiseRegistry';
import { registerHardwareUiEventListeners } from './deviceEventRegistration';
import { getSynchronize } from '../utils/getSynchronize';
import { runMethodWithUnlockPolicy } from '../protocols/protocol-v2/unlockPolicyRunner';
import {
  ProtocolV2UiInteractionCoordinator,
  isProtocolV2UiEnabled,
} from '../protocols/protocol-v2/uiInteraction';
import { createUiProgressMessageFilter } from '../utils/uiProgressThrottle';

import type { ConnectSettings, Features, KnownDevice } from '../types';
import type { CoreMessage, IFrameCallMessage, UiPromise, UiPromiseResponse } from '../events';
import type { DeviceEvents, InitOptions, RunOptions } from '../device/Device';
import type { SdkTracingContext } from '../utils/tracing';
import type { Deferred } from '@onekeyfe/hd-shared';
import type { BaseMethod } from '../api/BaseMethod';

const Log = getLogger(LoggerNames.Core);
const PRE_INITIALIZE_TTL_MS = 60 * 1000;
// Must exceed USER_CANCEL_ACTION_TIMEOUT_MS so waitForPendingPromise never releases
// a queued next call while an in-flight user cancel wire action is still settling.
export const PRE_PENDING_CALL_TIMEOUT_MS = USER_CANCEL_ACTION_TIMEOUT_MS + 2 * 1000;
const PRO2_USB_SIGNING_COOLDOWN_MS = 1000;

// Dedup/coalesce state for "pre-warm signal" methods (isPreWarmSignal),
// keyed by getPreWarmKey(): coalesce in-flight, skip if warmed within TTL.
const preWarmInflight = new Map<string, Promise<any>>();
const preWarmDoneAt = new Map<string, number>();

export type CoreContext = ReturnType<Core['getCoreContext']>;

function resolveDeriveCardano(method: BaseMethod): boolean | undefined {
  if (
    method.name.startsWith('allNetworkGetAddress') &&
    method.payload &&
    method.payload.bundle &&
    // @ts-expect-error
    method.payload.bundle.some(net => net && net.network === 'ada')
  ) {
    return true;
  }
  if (method.name.startsWith('cardano')) {
    return true;
  }
  // V1 Initialize only sends derive_cardano on an explicit true.
  // V2 AskPassphrase maps true to [Standard, Cardano] and anything else to [Standard].
  if (method.payload?.deriveCardano === true) {
    return true;
  }
  return undefined;
}

const parseInitOptions = (method?: BaseMethod): InitOptions => ({
  initSession: method?.payload.initSession,
  passphraseState: method?.payload.useEmptyPassphrase ? undefined : method?.payload.passphraseState,
  deviceId: method?.payload.deviceId,
  deriveCardano: method ? resolveDeriveCardano(method) : undefined,
  connectProtocol: method?.payload.connectProtocol,
  forceProtocolDetection: method?.payload.forceProtocolDetection,
  protocolV2DeviceInfoTimeoutMs: method?.payload.protocolV2DeviceInfoTimeoutMs,
});

let _core: Core | undefined;
const runtimeCores = new WeakSet<Core>();
let transportSwitchGeneration = 0;
let pendingTransportSwitch: Promise<void> = Promise.resolve();
let transportSwitchTeardown: Deferred<void> | undefined;
let _deviceList: DeviceList | undefined;
let _connector: DeviceConnector | undefined;
type PendingUiPromises = UiPromise<UiPromiseResponse['type']>[];
type UiRequestContext = Pick<CoreContext, 'uiPromises' | 'isActive' | 'postUiMessage'>;

const deviceCacheMap = new Map<string, Device>();
const pollingManager = new PollingStateManager();

let preConnectCache: {
  passphraseState: string | undefined;
} = {
  passphraseState: undefined,
};

const toError = (error: unknown): Error | undefined => {
  if (error instanceof Error) return error;
  if (error == null) return undefined;
  if (typeof error === 'string') return new Error(error);
  try {
    return new Error(JSON.stringify(error));
  } catch {
    return new Error(String(error));
  }
};

const isExpectedCompatibilityError = (error: unknown) =>
  error instanceof HardwareError && error.errorCode === HardwareErrorCode.DeviceNotSupportMethod;

const updateMethodRequestContext = (method: BaseMethod, updates: any) => {
  if (method.requestContext) {
    updateRequestContext(method.requestContext.responseID, updates);
  }
};

const completeMethodRequestContext = (method: BaseMethod, error?: unknown) => {
  if (!method.requestContext) {
    return;
  }
  completeRequestContext(method.requestContext.responseID, toError(error));
};

export const callAPI = async (context: CoreContext, message: CoreMessage) => {
  if (!message.id || !message.payload || message.type !== IFRAME.CALL) {
    return Promise.reject(ERRORS.TypedError('on call: message.id or message.payload is missing'));
  }

  // find api method
  let method!: BaseMethod;
  try {
    method = findMethod(message as IFrameCallMessage);
    method.connector = _connector;
    const shouldPostMessage = createUiProgressMessageFilter();
    method.postMessage = event => {
      // Allow terminal batch completion callbacks (e.g. AllNetworkGetAddressByLoop) to settle
      // and unregister caller listeners even after a transport switch retires this generation.
      if ((context.isActive() || event.event === IFRAME.CALLBACK) && shouldPostMessage(event)) {
        postMessage(event);
      }
    };
    method.setContext?.(context);
    method.context = context;

    method.requestContext = createRequestContext(method.responseID, method.name, {
      sdkInstanceId: context.sdkInstanceId,
      connectId: method.connectId,
    });

    Log.debug(`[${context.sdkInstanceId}] callAPI: ${formatRequestContext(method.requestContext)}`);

    method.init();
  } catch (error) {
    if (method) {
      completeMethodRequestContext(method, error);
      method.dispose();
    }
    return createResponseMessage(method?.responseID ?? message.id, false, { error });
  }

  if (!method.useDevice) {
    updateMethodRequestContext(method, { status: 'running' });
    try {
      const env = DataManager.getSettings('env');
      const isUsbDiscoveryProtected =
        DataManager.isBrowserWebUsb(env) ||
        DataManager.isDesktopWebUsb(env) ||
        env === 'react-native-usb' ||
        env === 'react-native-combined';
      const response =
        method.name === 'searchDevices' && isUsbDiscoveryProtected
          ? await context.methodSynchronize(() => method.run(), 'webusb-discovery')
          : await method.run();
      if (!context.isActive()) {
        const cancelled = ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled);
        completeMethodRequestContext(method, cancelled);
        return createResponseMessage(method.responseID, false, { error: cancelled });
      }
      completeMethodRequestContext(method);
      return createResponseMessage(method.responseID, true, response);
    } catch (error) {
      completeMethodRequestContext(method, error);
      return createResponseMessage(method.responseID, false, { error });
    }
  }
  // push method to queue
  // callApiQueue.push(method);

  // if (callApiQueue.length > 1) {
  //   Log.debug(
  //     'should cancel the previous method execution: ',
  //     callApiQueue.map(m => m.name)
  //   );
  // }

  const { requestQueue, methodSynchronize } = context;
  const error = await methodSynchronize(() => {
    for (const requestId of requestQueue.getRequestTasksId()) {
      const task = requestQueue.getTask(requestId);
      Log.debug(
        'pre request task: ',
        `task?.id: ${task?.id},
      task?.method.connectId: ${task?.method.connectId},
      task?.method.deviceId: ${task?.method.deviceId},
      task?.method.name: ${task?.method.name}`
      );
      // if (task) {
      //   return Promise.reject(ERRORS.TypedError(HardwareErrorCode.DeviceBusy));
      // }
    }
    return null;
  });

  if (error) {
    return createResponseMessage(method.responseID, false, { error });
  }

  // only the pre-warm signal (PreInitialize) forks here; normal methods fall
  // through to onCallDevice below, so the pre-warm dedup/guards never touch them
  if (method.isPreWarmSignal) {
    return handlePreWarmSignal(context, message, method);
  }

  return onCallDevice(context, message, method);
};

// Wrapper for "pre-warm signal" methods: coalesce in-flight same-key pre-warm,
// skip if warmed within TTL, else run + track. The "hang up so the next real
// call waits" part lives in onCallDevice (setPrePendingCallPromise).
const handlePreWarmSignal = async (
  context: CoreContext,
  message: CoreMessage,
  method: BaseMethod
): Promise<any> => {
  const createAckResponse = () => {
    completeMethodRequestContext(method);
    method.dispose();
    return createResponseMessage(method.responseID, true, true);
  };

  // no connectId: can't target a device safely, skip pre-warm (ack only)
  if (!method.connectId) {
    return createAckResponse();
  }

  const key = method.getPreWarmKey();

  const inflight = preWarmInflight.get(key);
  if (inflight) {
    // reply with THIS call's responseID (not the other call's response object)
    try {
      await inflight;
    } catch {
      // pre-warm is best-effort; ignore its failure for the coalesced caller
    }
    return createAckResponse();
  }

  const doneAt = preWarmDoneAt.get(key);
  if (typeof doneAt === 'number' && Date.now() - doneAt <= method.preWarmTtl) {
    return createAckResponse();
  }

  const run = onCallDevice(context, message, method);
  preWarmInflight.set(key, run);
  try {
    const result = await run;
    // Only remember the warm if it actually succeeded — a failed pre-warm must
    // not suppress the next pre-warm within the TTL.
    if (result?.success === true && result?.payload === true) {
      preWarmDoneAt.set(key, Date.now());
    }
    return result;
  } finally {
    if (preWarmInflight.get(key) === run) {
      preWarmInflight.delete(key);
    }
  }
};

const waitForPendingPromise = async (
  connectId: string,
  getPrePendingCallPromise: (connectId: string) => Promise<void> | undefined,
  removePrePendingCallPromise?: (connectId: string, promise: Promise<void>) => void
) => {
  const pendingPromise = getPrePendingCallPromise(connectId);
  if (pendingPromise) {
    Log.debug('pre pending call promise before call method, wait for it');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let completed = false;
    try {
      await Promise.race([
        pendingPromise,
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, PRE_PENDING_CALL_TIMEOUT_MS);
        }),
      ]);
      completed = !timedOut;
    } finally {
      if (timer) clearTimeout(timer);
      // Keep a rejected cleanup barrier for the next caller's safety check;
      // only a completed cleanup or a timeout may clear it.
      if (timedOut || completed) removePrePendingCallPromise?.(connectId, pendingPromise);
    }
    if (timedOut) {
      Log.warn('pre pending call promise timed out before call method', { connectId });
    }
    Log.debug('pre pending call promise before call method done');
  }
};

export function getPostCallPendingPromise(method: BaseMethod, device: Device): Promise<void> {
  const cleanupPromise = device.waitForRunCleanup();
  const env = DataManager.getSettings('env');
  const deviceType = device.getCurrentDeviceType();
  const requiresSigningCooldown =
    method.name.includes('Sign') &&
    (deviceType === EDeviceType.Pro2 || deviceType === EDeviceType.Neo) &&
    (DataManager.isBrowserWebUsb(env) ||
      DataManager.isDesktopWebUsb(env) ||
      env === 'node-usb' ||
      env === 'react-native-usb' ||
      (env === 'react-native-combined' &&
        (device.originalDescriptor?.commType
          ? device.originalDescriptor.commType === 'usb'
          : !DataManager.isBleConnect(env))));

  return requiresSigningCooldown
    ? cleanupPromise.then(() => wait(PRO2_USB_SIGNING_COOLDOWN_MS)).then(() => undefined)
    : cleanupPromise;
}

const onCallDevice = async (
  context: CoreContext,
  message: CoreMessage,
  method: BaseMethod
): Promise<any> => {
  let messageResponse: any;

  const { requestQueue, getPrePendingCallPromise, removePrePendingCallPromise } = context;

  updateMethodRequestContext(method, { status: 'running' });

  // Normalize undefined / null / '' to '' — they all mean "main wallet, no
  // passphrase". Without this, the first call (preConnectCache starts undefined)
  // or any '' call after a non-'' one is wrongly treated as a passphrase switch
  // and needlessly clears the device cache -> forces a re-enumeration Initialize.
  // A real switch ('' <-> 'stateX', or 'stateX' <-> 'stateY') still differs.
  const normalizePassphraseState = (s?: string | null) => s || '';
  const connectStateChange =
    normalizePassphraseState(preConnectCache.passphraseState) !==
    normalizePassphraseState(method.payload.passphraseState);

  preConnectCache = {
    passphraseState: method.payload.passphraseState,
  };

  if (connectStateChange || method.payload.initSession) {
    Log.debug('passphrase state change, clear device cache');
    DevicePool.clearDeviceCache(method.payload.connectId);
  }

  // Register before waiting so cancellation also covers queued requests.
  const task = requestQueue.createTask(method);

  // Pre-warm holds the device as a per-connectId callback task so a concurrent
  // real call waits (before ensureConnected) instead of racing its Initialize.
  // Only covers pre-warm -> real-call ordering; the reverse is fail-closed.
  let preWarmCallbackTask: Deferred<void> | undefined;
  let device: Device;
  try {
    const connectId = method.connectId ?? '';
    if (connectId) {
      await requestQueue.waitForTask(task, () => context.waitForCallbackTasks(connectId));
    }
    await requestQueue.waitForTask(task, () =>
      waitForPendingPromise(
        method.connectId ?? '',
        getPrePendingCallPromise,
        removePrePendingCallPromise
      )
    );
    if (method.isPreWarmSignal && method.connectId) {
      preWarmCallbackTask = createDeferred<void>();
      context.registerCallbackTask(method.connectId, preWarmCallbackTask);
    }
    /**
     * Polling to ensure successful connection
     */
    const pollingId = pollingManager.start(connectId);
    const env = DataManager.getSettings('env');
    const connect = () =>
      ensureConnected(context, method, connectId, pollingId, method.abortSignal);
    const isUsbConnect =
      DataManager.isBrowserWebUsb(env) ||
      DataManager.isDesktopWebUsb(env) ||
      env === 'react-native-usb' ||
      (env === 'react-native-combined' && !DataManager.isBleConnect(env));
    // Discovery may acquire USB endpoints. Finish it before initializing a public
    // request; once registered, that request makes discovery use cached state only.
    if (isUsbConnect) {
      // Synchronization can keep the connect action queued after the caller is
      // cancelled. Observe that promise so a late device-not-found error does
      // not become an unhandled rejection.
      const connectPromise = context.methodSynchronize(async () => {
        if (method.abortSignal?.aborted) {
          throw ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled);
        }
        return connect();
      }, 'webusb-discovery');
      connectPromise.catch(() => undefined);
      device = await requestQueue.waitForTask(task, () => connectPromise);
    } else {
      device = await connect();
    }
    if (method.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled);
    }
  } catch (e) {
    preWarmCallbackTask?.resolve();
    Log.debug('ensureConnected error: ', e);

    completeMethodRequestContext(method, e);

    if (e.name === 'AbortError' || e.message === 'Request aborted') {
      requestQueue.releaseTask(method.responseID);
      return createResponseMessage(method.responseID, false, {
        error: ERRORS.TypedError(HardwareErrorCode.ActionCancelled, 'Request cancelled by user'),
      });
    }
    requestQueue.releaseTask(method.responseID);
    return createResponseMessage(method.responseID, false, { error: e });
  }

  if (method.payload?.onlyConnectBleDevice) {
    preWarmCallbackTask?.resolve();
    Log.debug('Call API - only connect ble device: ', device?.mainId);
    // This early return bypasses the normal-path bookkeeping at the end of the
    // call. Without it the task leaks and haunts every later queue snapshot
    // and cancel sweep (field log: a completed task lingered for 6 minutes),
    // and the request stays in the active maps, so repeated preconnects pile
    // up phantom work in diagnostics.
    completeMethodRequestContext(method);
    requestQueue.releaseTask(method.responseID);
    return createResponseMessage(method.responseID, true, null);
  }

  Log.debug('Call API - setDevice: ', device.mainId);
  method.setDevice?.(device);
  method.context = context;

  updateMethodRequestContext(method, {
    deviceInstanceId: device.instanceId,
    commandsInstanceId: device.commands?.instanceId,
  });

  const activeRequests = getActiveRequestsByDeviceInstance(device.instanceId);
  if (activeRequests.length > 0) {
    Log.warn(
      `[${method.instanceId}] Device ${device.instanceId} has ${activeRequests.length} active requests:`,
      activeRequests.map(formatRequestContext)
    );
  }

  registerHardwareUiEventListeners(device, {
    pin: (...event) => onDevicePinHandler(context, ...event),
    pinOnDevice: onEnterPinOnDeviceHandler,
    pinOnDeviceComplete: onPinOnDeviceCompleteHandler,
    button: onDeviceButtonHandler,
    passphrase: message.payload.useEmptyPassphrase
      ? onEmptyPassphraseHandler
      : (...event) => onDevicePassphraseHandler(context, ...event),
    passphraseOnDevice: onEnterPassphraseOnDeviceHandler,
    attachPinOnDevice: onEnterAttachPinOnDeviceHandler,
  });
  device.on(DEVICE.FEATURES, onDeviceFeaturesHandler);
  device.on(DEVICE.STATE, onDeviceStateHandler);
  device.on(DEVICE.SELECT_DEVICE_IN_BOOTLOADER_FOR_WEB_DEVICE, (...event) =>
    onSelectDeviceInBootloaderForWebDeviceHandler(context, ...event)
  );

  const protocolV2UiCoordinator = new ProtocolV2UiInteractionCoordinator(
    device,
    context.postUiMessage
  );
  let protocolV2Operation = false;
  let protocolV2CloseEmitted = false;
  device.beginProtocolV2UiInteraction();
  device.on(DEVICE.SELECT_DEVICE_FOR_SWITCH_FIRMWARE_WEB_DEVICE, (...event) =>
    onSelectDeviceForSwitchFirmwareWebDeviceHandler(context, ...event)
  );

  try {
    // Wait for any pending task except our own (self-wait would deadlock).
    const { connectId } = method;
    if (connectId) {
      await requestQueue.waitForTask(task, () =>
        context.waitForCallbackTasks(connectId, preWarmCallbackTask)
      );
    }

    const pendingBarrierKey =
      method.connectId || device.originalDescriptor?.id || device.mainId || '';
    await requestQueue.waitForTask(task, () =>
      waitForPendingPromise(
        pendingBarrierKey,
        getPrePendingCallPromise,
        removePrePendingCallPromise
      )
    );

    const inner = async (): Promise<void> => {
      // Protocol is established from an active device response during acquire/initialize.
      // Reject unsupported methods before any method-specific device command is sent.
      method.assertProtocolSupported(device.getProtocol(), device.getCurrentFirmwareType());
      protocolV2Operation = device.isProtocolV2();

      // check firmware version
      const versionRange = device.getCurrentMethodVersionRange(
        type => method.getVersionRange()[type]
      );
      const currentFirmwareVersion = device.getCurrentFirmwareVersionString() ?? '0.0.0';
      const currentBleVersion = device.getCurrentBLEFirmwareVersionString() ?? '0.0.0';
      const deviceFirmwareType = device.getCurrentFirmwareType();
      let newVersionStatus: ReturnType<typeof DataManager.getFirmwareStatus> | undefined;

      // Defective-batch and forced-update gates depend on V1 features/remote config.
      // Pro2 joins after DataManager supports its profile firmwareStatus.
      if (device.features && !device.isProtocolV2()) {
        await DataManager.checkAndReloadData();

        // 检测故障固件设备
        if (findDefectiveBatchDevice(device.features)) {
          const defectiveInfo = getDefectiveDeviceInfo(device.features);
          if (defectiveInfo) {
            throw createDefectiveFirmwareError(
              defectiveInfo.serialNo,
              defectiveInfo.seVersion || 'Unknown',
              defectiveInfo.deviceType,
              method.connectId,
              method.deviceId
            );
          }
        }

        newVersionStatus = DataManager.getFirmwareStatus(device.features, deviceFirmwareType);
        const bleVersionStatus = DataManager.getBLEFirmwareStatus(device.features);

        if (
          (newVersionStatus === 'required' || bleVersionStatus === 'required') &&
          method.skipForceUpdateCheck === false
        ) {
          // Get current version information for error reporting
          const currentVersions = {
            firmware: currentFirmwareVersion,
            ble: currentBleVersion,
          };

          // Provide more specific error message based on which version check failed
          const requiredUpdates: ('firmware' | 'ble')[] = [];
          if (newVersionStatus === 'required') {
            requiredUpdates.push('firmware');
          }
          if (bleVersionStatus === 'required') {
            requiredUpdates.push('ble');
          }
          throw createNewFirmwareForceUpdateHardwareError(
            method.connectId,
            method.deviceId,
            requiredUpdates,
            currentVersions
          );
        }
      }

      if (versionRange) {
        if (semver.valid(versionRange.min) && semver.lt(currentFirmwareVersion, versionRange.min)) {
          if (newVersionStatus === 'none' || newVersionStatus === 'valid') {
            throw createNewFirmwareUnReleaseHardwareError({
              currentVersion: currentFirmwareVersion,
              requireVersion: versionRange.min,
              methodName: method.name,
              firmwareType: deviceFirmwareType,
            });
          }

          return Promise.reject(
            createNeedUpgradeFirmwareHardwareError({
              currentVersion: currentFirmwareVersion,
              requireVersion: versionRange.min,
              methodName: method.name,
              firmwareType: deviceFirmwareType,
            })
          );
        }
        if (
          versionRange.max &&
          semver.valid(versionRange.max) &&
          semver.gte(currentFirmwareVersion, versionRange.max)
        ) {
          return Promise.reject(
            createDeprecatedHardwareError(currentFirmwareVersion, versionRange.max, method.name)
          );
        }
      } else if (method.strictCheckDeviceSupport) {
        throw createDeviceNotSupportMethodError(method.name, deviceFirmwareType);
      }

      // check call method mode
      const unexpectedMode = device.hasUnexpectedMode(
        method.allowDeviceMode,
        method.requireDeviceMode
      );
      if (unexpectedMode) {
        if (unexpectedMode === UI_REQUEST_CONST.NOT_IN_BOOTLOADER) {
          return Promise.reject(ERRORS.TypedError(HardwareErrorCode.RequiredButInBootloaderMode));
        }
        if (unexpectedMode === UI_REQUEST_CONST.BOOTLOADER) {
          return Promise.reject(ERRORS.TypedError(HardwareErrorCode.NotAllowInBootloaderMode));
        }
        return Promise.reject(
          ERRORS.TypedError(HardwareErrorCode.DeviceUnexpectedMode, unexpectedMode)
        );
      }

      try {
        let deviceIdCheckedDuringUnlockPreflight = false;
        const response = await runMethodWithUnlockPolicy<object>(method, device, {
          uiCoordinator: protocolV2UiCoordinator,
          afterStatusBeforeUnlock: () => {
            if (method.deviceId && method.checkDeviceId) {
              if (!device.checkDeviceId(method.deviceId)) {
                throw ERRORS.TypedError(HardwareErrorCode.DeviceCheckDeviceIdError);
              }
              deviceIdCheckedDuringUnlockPreflight = true;
            }
          },
          prepare: async () => {
            if (method.deviceId && method.checkDeviceId && !deviceIdCheckedDuringUnlockPreflight) {
              const isSameDeviceID = await checkLiveDeviceId(device, method.deviceId);
              if (!isSameDeviceID) {
                throw ERRORS.TypedError(HardwareErrorCode.DeviceCheckDeviceIdError);
              }
            }

            /**
             * check firmware release info
             */
            method.checkFirmwareRelease();

            /**
             * check additional supported feature
             */
            method.checkDeviceSupportFeature();

            // reconfigure messages
            if (_deviceList && device.features && !device.isProtocolV2()) {
              await TransportManager.reconfigure(device.features);
            }

            // Check to see if it is safe to use Passphrase
            checkPassphraseEnableState(method, device.features);

            if (shouldCheckPassphraseState(method, device)) {
              // check version
              const support = device.supportNewPassphrase();
              if (!support.support) {
                throw ERRORS.TypedError(
                  HardwareErrorCode.DeviceNotSupportPassphrase,
                  `Device not support passphrase, please update to ${support.require}`,
                  {
                    require: support.require,
                  }
                );
              }

              // Check Device passphrase State after the Protocol V2 pre-unlock gate.
              const passphraseStateSafety = await device.checkPassphraseStateSafety(
                method.payload?.passphraseState,
                method.payload?.useEmptyPassphrase,
                method.payload?.skipPassphraseCheck,
                resolveDeriveCardano(method),
                method.protocolV2UnlockContext?.preflightMainPinSelected
              );

              // Double check, handles the special case of Touch/Pro
              checkPassphraseEnableState(method, device.features);

              if (!passphraseStateSafety) {
                DevicePool.clearDeviceCache(method.payload.connectId);
                throw ERRORS.TypedError(HardwareErrorCode.DeviceCheckPassphraseStateError);
              }

              // Protocol V2 emits the PIN phase completion from DeviceSessionAskPin.
              // Keep the legacy compatibility close for Protocol V1 only.
              if (!device.isProtocolV2()) {
                postMessage(createUiMessage(UI_REQUEST.CLOSE_UI_PIN_WINDOW));
              }
            }

            // Automatic check safety_check level for Kovan, Ropsten, Rinkeby, Goerli test networks.
            try {
              await method.checkSafetyLevelOnTestNet();
            } catch (e) {
              throw e instanceof HardwareError
                ? e
                : ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'open safety check failed.');
            }

            method.device?.commands?.checkDisposed();
          },
        });
        if (!context.isActive() || !requestQueue.getTask(method.responseID)) {
          Log.debug('Call API - Ignore late inner method result after cancellation or switch');
          return;
        }
        messageResponse = createResponseMessage(method.responseID, true, response);
        // Preserve the acknowledged result while the next call waits for cleanup and cooldown.
        if (method.connectId) {
          context.setPrePendingCallPromise(
            method.connectId,
            getPostCallPendingPromise(method, device)
          );
        }
        requestQueue.resolveRequest(method.responseID, messageResponse);
        completeMethodRequestContext(method);
      } catch (error) {
        // Invalidate preInitialize cache on any operation failure so the next
        // request always sends a real Initialize instead of skipping it on a
        // device whose firmware FSM may still be waiting for ButtonAck/Cancel.
        device.clearPreInitialized();
        // Device.run may release the request before transport callbacks finish after a timeout.
        // Ignore the stale callback because the caller already received the connection error.
        if (!requestQueue.getTask(method.responseID)) {
          Log.debug(`Call API - Ignore late inner method result`, error);
          return;
        }
        Log.debug(`Call API - Inner Method Run Error`, error);
        messageResponse = createResponseMessage(method.responseID, false, { error });
        if (method.connectId) {
          context.setPrePendingCallPromise(
            method.connectId,
            getPostCallPendingPromise(method, device)
          );
        }
        requestQueue.resolveRequest(method.responseID, messageResponse);
        completeMethodRequestContext(method, error);

        // Re-throw errors that need to trigger device release/disconnect in Device._runInner
        if (
          error instanceof HardwareError &&
          ERROR_CODES_REQUIRE_RELEASE.includes(error.errorCode as any)
        ) {
          throw error;
        }
      } finally {
        if (isProtocolV2UiEnabled(method)) {
          protocolV2CloseEmitted = protocolV2UiCoordinator.close({
            ensureOperationClose: protocolV2Operation,
            protocolV2Operation,
          });
        }
      }
    };
    Log.debug('Call API - Device Run: ', device.mainId);

    const runOptions: RunOptions = {
      keepSession: method.payload.keepSession,
      skipInitialize: canSkipInitialize(method, device),
      ...parseInitOptions(method),
    };
    if (method.abortSignal?.aborted) {
      throw ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled);
    }
    const deviceRun = () => device.run(inner, runOptions);
    task.callPromise = createDeferred<any>(deviceRun);

    try {
      return await task.callPromise.promise;
    } catch (e) {
      if (!isExpectedCompatibilityError(e)) {
        Log.debug('Device Run Error: ', e);
      }
      completeMethodRequestContext(method, e);
      return createResponseMessage(method.responseID, false, { error: e });
    }
  } catch (error) {
    messageResponse = createResponseMessage(method.responseID, false, { error });
    requestQueue.rejectRequest(
      method.responseID,
      ERRORS.TypedError(HardwareErrorCode.CallMethodError, error.message)
    );
    Log.debug('Call API - Run Error: ', error);
    completeMethodRequestContext(method, error);
    return messageResponse;
  } finally {
    // Release the pre-warm callback task so the next real call can proceed.
    preWarmCallbackTask?.resolve();

    const response = messageResponse;

    if (response) {
      if (method) {
        method.dispose();
      }
    }

    // remove method from queue
    // const index = method.responseID
    //   ? callApiQueue.findIndex(m => m.responseID === method.responseID)
    //   : -1;
    // if (index > -1) {
    //   callApiQueue.splice(index, 1);
    //   Log.debug(
    //     'Remove the finished method from the queue： ',
    //     callApiQueue.map(m => m.name)
    //   );
    // }

    requestQueue.releaseTask(method.responseID);

    if (isProtocolV2UiEnabled(method)) {
      if (!protocolV2CloseEmitted && protocolV2Operation) {
        protocolV2CloseEmitted = protocolV2UiCoordinator.close({
          ensureOperationClose: true,
          protocolV2Operation: true,
        });
      }
      if (!protocolV2CloseEmitted && context.isActive()) {
        closePopup();
      }
    }

    cleanup(context.uiPromises);

    if (device) {
      const stillActive = getActiveRequestsByDeviceInstance(device.instanceId);
      if (stillActive.length > 1) {
        Log.warn(
          `[${method.instanceId}] Removing listeners while ${stillActive.length} requests are active!`,
          {
            deviceInstanceId: device.instanceId,
            activeRequests: stillActive.map(formatRequestContext),
            pinListeners: device.listenerCount(DEVICE.PIN),
          }
        );
      } else {
        removeDeviceListener(device);
      }
    }
  }
};

const BLE_MAC_OR_UUID_REGEX =
  /^(([0-9a-f]{2}[:-]){5}[0-9a-f]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

async function initDeviceList(method: BaseMethod, abortSignal?: AbortSignal) {
  const env = DataManager.getSettings('env');
  const shouldSkipCombinedEnumerate =
    env === 'react-native-combined' &&
    Boolean(method.connectId) &&
    (BLE_MAC_OR_UUID_REGEX.test(method.connectId as string) ||
      deviceCacheMap.get(method.connectId as string)?.originalDescriptor?.commType === 'ble');
  if (
    DataManager.isBleConnect(env) &&
    method.connectId &&
    (env !== 'react-native-combined' || shouldSkipCombinedEnumerate)
  ) {
    await TransportManager.configure();
    return;
  }

  if (!_deviceList) {
    _deviceList = new DeviceList();
    await TransportManager.configure();
    _deviceList.connector = _connector;
  }

  const initOptions = parseInitOptions(method);
  if (method.payload.onlyConnectBleDevice !== undefined) {
    initOptions.onlyConnectBleDevice = method.payload.onlyConnectBleDevice;
  }
  if (abortSignal) {
    initOptions.abortSignal = abortSignal;
  }
  await _deviceList.getDeviceLists(method.connectId, initOptions);
}

function initDevice(method: BaseMethod) {
  if (!_deviceList) {
    throw ERRORS.TypedError(HardwareErrorCode.DeviceListNotInitialized);
  }

  let device: Device | typeof undefined;
  const allDevices = _deviceList.allDevices();

  if (method.payload?.detectBootloaderDevice && allDevices.some(d => d.isBootloader())) {
    throw ERRORS.TypedError(HardwareErrorCode.DeviceDetectInBootloaderMode);
  }

  if (method.connectId) {
    device = _deviceList.getDevice(method.connectId);
    if (!device && method.name === 'firmwareUpdateV4' && allDevices.length === 1) {
      const [singleDevice] = allDevices;
      if (singleDevice.isBootloader()) {
        Log.debug(
          'firmwareUpdateV4 uses the only bootloader device when connectId changed after reboot'
        );
        device = singleDevice;
      }
    }
  } else if (allDevices.length === 1) {
    [device] = allDevices;
  } else if (allDevices.length > 1) {
    throw ERRORS.TypedError(
      [
        'firmwareUpdateV4',
        'firmwareUpdateV3',
        'firmwareUpdateV2',
        'checkFirmwareRelease',
        'checkBootloaderRelease',
        'checkBLEFirmwareRelease',
      ].includes(method.name)
        ? HardwareErrorCode.FirmwareUpdateLimitOneDevice
        : HardwareErrorCode.SelectDevice
    );
  }

  if (!device) {
    const env = DataManager.getSettings('env');
    // Browser WebUSB needs permission prompt, desktop WebUSB doesn't
    if (DataManager.isBrowserWebUsb(env)) {
      throw ERRORS.TypedError(HardwareErrorCode.WebDeviceNotFoundOrNeedsPermission);
    }
    throw ERRORS.TypedError(HardwareErrorCode.DeviceNotFound);
  }

  // inject properties
  device.deviceConnector = _connector;

  return device;
}

function initDeviceForBle(method: BaseMethod) {
  if (!method.connectId && !_deviceList) {
    throw ERRORS.TypedError(HardwareErrorCode.DeviceListNotInitialized);
  }

  if (!method.connectId) {
    return initDevice(method);
  }

  let device: Device;
  if (deviceCacheMap.has(method.connectId)) {
    device = deviceCacheMap.get(method.connectId) as Device;
  } else {
    device = Device.fromDescriptor(
      { id: method.connectId } as OneKeyDeviceInfo,
      method.sdkInstanceId
    );
    deviceCacheMap.set(method.connectId, device);
  }
  device.deviceConnector = _connector;
  return device;
}

/**
 * Check if we can skip initialize for this method
 */
function canSkipInitialize(method: BaseMethod, device: Device): boolean {
  const reasons: string[] = [];
  // only sign-style methods opt in; getAddress/getPublicKey never do
  if (!method.allowUsePreInitialize) reasons.push('method.disallow');
  // caller must opt in per call
  if (!method.payload?.usePreInitialize) reasons.push('payload.usePreInitialize=false');
  // no connectId: can't pin the target device, never skip
  if (!method.connectId) reasons.push('connectId.missing');
  // passphrase state must match the pre-initialize
  if (!device.isPreInitializeMetaMatch(method.payload)) reasons.push('meta.mismatch');
  // device must have been initialized before.
  if (device.isUnacquired()) reasons.push('deviceInfo.missing');
  // within pre-initialize TTL
  if (!device.isPreInitializedValid(PRE_INITIALIZE_TTL_MS)) reasons.push('ttl.expired');

  if (reasons.length) {
    Log.debug(`[PRE-INIT][MISS] method=${method.name} ${reasons.join(',')}`);
    return false;
  }

  const savedMs = device.getLastInitializeDuration();
  const saved = typeof savedMs === 'number' ? `saved ${savedMs}ms` : 'within TTL + meta match';
  Log.debug(`[PRE-INIT][HIT] method=${method.name} skip Initialize (${saved})`);

  return true;
}

export function isRetryableBleProtocolV2ProbeError(method: BaseMethod, error: unknown) {
  const typedError = error as { errorCode?: unknown; params?: { expectedProtocol?: unknown } };
  return (
    method.payload.connectProtocol === 'V2' &&
    typedError?.errorCode === HardwareErrorCode.TransportProtocolProbeFailed &&
    typedError.params?.expectedProtocol === 'V2'
  );
}

export function isRetryableBleConnectionError(method: BaseMethod, error: unknown) {
  if (method.device?.wasInterruptedByUser()) {
    return false;
  }
  const typedError = error as {
    errorCode?: unknown;
    params?: { acquireDeadlineExceeded?: unknown; expectedProtocol?: unknown };
  };
  if (
    typedError?.errorCode === HardwareErrorCode.BleTimeoutError &&
    typedError.params?.acquireDeadlineExceeded === true
  ) {
    return false;
  }
  return (
    typedError?.errorCode === HardwareErrorCode.BleTimeoutError ||
    typedError?.errorCode === HardwareErrorCode.BleConnectedError ||
    (typedError?.errorCode === HardwareErrorCode.TransportProtocolProbeFailed &&
      !typedError.params?.expectedProtocol) ||
    isRetryableBleProtocolV2ProbeError(method, error) ||
    isMissingDetectedProtocolV2Error(method, error)
  );
}

export function isMissingDetectedProtocolV2Error(method: BaseMethod, error: unknown) {
  const typedError = error as { errorCode?: unknown; message?: unknown };
  return (
    method.payload.connectProtocol === 'V2' &&
    typedError?.errorCode === HardwareErrorCode.RuntimeError &&
    typeof typedError.message === 'string' &&
    typedError.message.includes('Device protocol has not been detected')
  );
}

export function isDeviceIdentityMismatchError(error: unknown) {
  return (
    (error as { errorCode?: unknown })?.errorCode === HardwareErrorCode.DeviceCheckDeviceIdError
  );
}

/**
 * If the Bluetooth connection times out, retry up to 6 times
 * @param retryCount - Current retry count (default 0)
 */
// device.acquire awaits a transport reply with no deadline of its own; a
// transport that never settles (field case: Electron main lost an IPC reply,
// "reply was never sent" after 5 minutes) hangs the call forever and cancel()
// only takes effect at poll checkpoints. Race acquire against a deadline and
// the caller's abort signal so the hang is bounded and cancel is immediate.
const BLE_ACQUIRE_DEADLINE_MS = 60 * 1000;

function raceBleAcquire<T>(acquirePromise: Promise<T>, abortSignal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      abortSignal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () =>
      settle(() => reject(ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled)));
    const deadline = setTimeout(
      () =>
        settle(() =>
          reject(
            ERRORS.TypedError(
              HardwareErrorCode.BleTimeoutError,
              `BLE acquire exceeded ${BLE_ACQUIRE_DEADLINE_MS}ms deadline`,
              { acquireDeadlineExceeded: true }
            )
          )
        ),
      BLE_ACQUIRE_DEADLINE_MS
    );
    // Attach before any early return so a late settlement of acquirePromise
    // is always consumed — an abort or deadline must never leave the acquire
    // rejection unhandled.
    acquirePromise.then(
      value => settle(() => resolve(value)),
      error => settle(() => reject(error))
    );
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort);
    }
  });
}

async function connectDeviceForBle(
  method: BaseMethod,
  device: Device,
  abortSignal?: AbortSignal,
  retryCount = 0
) {
  try {
    if (abortSignal?.aborted || device.wasInterruptedByUser()) {
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    if (method.payload.forceProtocolDetection && device.hasDeviceAcquire()) {
      await device.release();
    }
    const shouldAcquire =
      method.payload.forceProtocolDetection ||
      !device.hasDeviceAcquire() ||
      !device.commands ||
      device.commands.disposed;
    if (shouldAcquire) {
      const connectProtocol = resolveBleConnectProtocol(method);
      // The deadline/abort guards are scoped to the desktop electron
      // transport: its IPC acquire is the only path with a proven
      // never-settling failure mode, while react-native/lowlevel acquire may
      // legitimately block on a user-driven system bonding prompt for longer
      // than any sane deadline. Other envs keep the plain acquire unchanged.
      const useAcquireGuards = DataManager.getSettings('env') === 'desktop-web-ble';
      // A cancel landing during the retry backoff must not start a new acquire.
      if (useAcquireGuards && abortSignal?.aborted) {
        throw ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled);
      }
      if (!useAcquireGuards) {
        await device.acquire(connectProtocol, {
          forceProtocolDetection: method.payload.forceProtocolDetection,
          onlyConnectBleDevice: method.payload.onlyConnectBleDevice,
          abortSignal,
        });
      } else {
        const attemptAbortController = new AbortController();
        const forwardAbort = () => attemptAbortController.abort();
        if (abortSignal) {
          if (abortSignal.aborted) {
            attemptAbortController.abort();
          } else {
            abortSignal.addEventListener('abort', forwardAbort, { once: true });
          }
        }
        try {
          await raceBleAcquire(
            device.acquire(connectProtocol, {
              forceProtocolDetection: method.payload.forceProtocolDetection,
              onlyConnectBleDevice: method.payload.onlyConnectBleDevice,
              abortSignal: attemptAbortController.signal,
            }),
            abortSignal
          );
        } catch (err) {
          // Abort the per-attempt signal so a late-settling setup IPC cannot continue into
          // a session-resetting V1 wake after the 60s desktop acquire deadline expires.
          attemptAbortController.abort();
          // A deadline hit means the transport is wedged mid-acquire; drop the
          // link before the retry so it cold-connects instead of stacking a
          // second connect onto the half-open one.
          if (
            err.errorCode === HardwareErrorCode.BleTimeoutError &&
            device.mainId &&
            device.deviceConnector
          ) {
            await device.deviceConnector.disconnect(device.mainId).catch(() => undefined);
            device.markTransportDisconnected();
          }
          throw err;
        } finally {
          abortSignal?.removeEventListener('abort', forwardAbort);
        }
      }
    }
    if (method.payload?.onlyConnectBleDevice) {
      if (shouldAcquire) {
        DevicePool.emitter.emit(DEVICE.CONNECT, device);
      }
      return;
    }
    // Skip initialize if conditions are met
    if (!canSkipInitialize(method, device)) {
      const initOptions = parseInitOptions(method);
      await device.initialize(initOptions);
      if (abortSignal?.aborted || device.wasInterruptedByUser()) {
        device.clearPreInitialized();
        throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
      }
      device.markPreInitialized({
        passphraseState: initOptions.passphraseState,
      });
    }
    if (shouldAcquire) {
      DevicePool.emitter.emit(DEVICE.CONNECT, device);
    }
  } catch (err) {
    if (abortSignal?.aborted || device.wasInterruptedByUser()) {
      device.clearPreInitialized();
      throw ERRORS.TypedError(HardwareErrorCode.DeviceInterruptedFromUser);
    }
    const requiresColdReconnect = isMissingDetectedProtocolV2Error(method, err);
    // Device.run()'s REQUIRE_DISCONNECT handling never sees acquire/initialize
    // failures, so with keep-alive a wedged link would be reused by every retry
    // (field case: Initialize timing out at 25s per attempt, forever). Drop it
    // here so the next retry cold-connects.
    if (
      (ERROR_CODES_REQUIRE_DISCONNECT.includes(err.errorCode) || requiresColdReconnect) &&
      device.mainId &&
      device.deviceConnector
    ) {
      await device.deviceConnector.disconnect(device.mainId).catch(() => undefined);
      // The connector only drops the link; `deviceAcquired` is reset by
      // release()/markTransportDisconnected() alone. Leaving it set makes the
      // next attempt skip acquire and initialize onto the link we just cut.
      device.markTransportDisconnected();
    }
    if (isRetryableBleConnectionError(method, err) && retryCount < 6) {
      const nextRetry = retryCount + 1;
      Log.debug(`Bluetooth connection will retry, retry count: ${nextRetry}`);
      await wait(3000);
      await connectDeviceForBle(method, device, abortSignal, nextRetry);
    } else {
      throw err;
    }
  }
}

export function resolveBleConnectProtocol(method: BaseMethod): ProtocolType | undefined {
  if (method.payload.connectProtocol === 'V1' || method.payload.connectProtocol === 'V2') {
    return method.payload.connectProtocol;
  }
  const supportedProtocols = method.getSupportedProtocols();
  return supportedProtocols.length === 1 && supportedProtocols[0] === 'V2' ? 'V2' : undefined;
}

type IPollFn<T> = (time?: number) => T;
// eslint-disable-next-line @typescript-eslint/require-await
const ensureConnected = async (
  _context: CoreContext,
  method: BaseMethod,
  connectId: string,
  pollingId: number,
  abortSignal?: AbortSignal
) => {
  let tryCount = 0;
  const MAX_RETRY_COUNT =
    method.payload && typeof method.payload.retryCount === 'number' ? method.payload.retryCount : 5;
  const POLL_INTERVAL_TIME = (method.payload && method.payload.pollIntervalTime) || 1000;
  const TIME_OUT = (method.payload && method.payload.timeout) || 10000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastInitializeError: any;
  Log.debug(
    `EnsureConnected function start, MAX_RETRY_COUNT=${MAX_RETRY_COUNT}, POLL_INTERVAL_TIME=${POLL_INTERVAL_TIME}  `
  );

  const poll: IPollFn<Promise<Device>> = async (time = POLL_INTERVAL_TIME) =>
    // eslint-disable-next-line no-async-promise-executor
    new Promise(async (resolve, reject) => {
      const abort = () => {
        if (abortSignal && abortSignal.aborted) {
          if (timer) {
            clearTimeout(timer);
          }
          reject(ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled));
          return true;
        }
        return false;
      };

      if (abort()) {
        return;
      }

      if (!pollingManager.isActive(connectId, pollingId)) {
        Log.debug('EnsureConnected function stop, polling id: ', pollingId);
        reject(ERRORS.TypedError(HardwareErrorCode.PollingStop));
        return;
      }

      let pollSettled = false;
      const clearPollTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      // 单次连接确保不超时
      clearPollTimer();
      const pollAbortController = new AbortController();
      const cleanupPollAbort = () => {
        abortSignal?.removeEventListener('abort', onParentAbort);
      };
      const onParentAbort = () => {
        pollAbortController.abort();
        if (!pollSettled) {
          pollSettled = true;
          clearPollTimer();
          cleanupPollAbort();
          reject(ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled));
        }
      };
      if (abortSignal) {
        if (abortSignal.aborted) {
          pollAbortController.abort();
        } else {
          abortSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      let timedOut = false;
      let permissionWaitBaselineMs =
        TransportManager.transport?.getPermissionWaitTimeMs?.() ?? 0;
      const armPollTimeout = (delayMs = TIME_OUT) => {
        clearPollTimer();
        timer = setTimeout(() => {
          timer = null;
          if (pollSettled || timedOut || abort()) {
            return;
          }
          // If the transport is awaiting a bounded system permission prompt
          // (e.g. Android USB Host dialog), suspend the connection timeout until
          // the prompt settles, then budget full TIME_OUT for probing/initialization.
          const permissionWait = TransportManager.transport?.getPermissionWaitPromise?.();
          if (permissionWait) {
            permissionWait.then(
              () => {
                if (pollSettled || timedOut || abort()) {
                  return;
                }
                if (!pollingManager.isActive(connectId, pollingId)) {
                  pollSettled = true;
                  cleanupPollAbort();
                  reject(ERRORS.TypedError(HardwareErrorCode.PollingStop));
                  return;
                }
                permissionWaitBaselineMs =
                  TransportManager.transport?.getPermissionWaitTimeMs?.() ??
                  permissionWaitBaselineMs;
                armPollTimeout(TIME_OUT);
              },
              () => {
                if (pollSettled || timedOut || abort()) {
                  return;
                }
                permissionWaitBaselineMs =
                  TransportManager.transport?.getPermissionWaitTimeMs?.() ??
                  permissionWaitBaselineMs;
                armPollTimeout(TIME_OUT);
              }
            );
            return;
          }
          // If permission cleared shortly before this timer fired, credit the
          // time spent waiting on the user prompt so probing keeps its full budget.
          const currentPermissionWaitMs =
            TransportManager.transport?.getPermissionWaitTimeMs?.() ?? permissionWaitBaselineMs;
          const spentInPermissionMs = Math.max(
            0,
            currentPermissionWaitMs - permissionWaitBaselineMs
          );
          if (spentInPermissionMs > 0) {
            permissionWaitBaselineMs = currentPermissionWaitMs;
            armPollTimeout(Math.min(spentInPermissionMs, TIME_OUT));
            return;
          }
          timedOut = true;
          pollSettled = true;
          pollAbortController.abort();
          cleanupPollAbort();
          reject(ERRORS.TypedError(HardwareErrorCode.PollingTimeout));
        }, delayMs);
      };
      armPollTimeout();

      tryCount += 1;
      Log.debug('EnsureConnected function try count: ', tryCount, ' poll interval time: ', time);
      try {
        await initDeviceList(method, pollAbortController.signal);
        lastInitializeError = undefined;
      } catch (error) {
        lastInitializeError = error;
        Log.debug('device list error: ', error);
        if (timedOut || pollSettled) {
          return;
        }
        if (
          [
            HardwareErrorCode.BridgeNotInstalled,
            HardwareErrorCode.BridgeTimeoutError,
            HardwareErrorCode.BridgeNeedsPermission,
            HardwareErrorCode.WebUsbDeviceAccessError,
            HardwareErrorCode.TransportProtocolProbeFailed,
            HardwareErrorCode.TransportProtocolMismatch,
          ].includes(error.errorCode)
        ) {
          pollSettled = true;
          clearPollTimer();
          cleanupPollAbort();
          _deviceList = undefined;
          reject(error);
          return;
        }
        if (error.errorCode === HardwareErrorCode.TransportNotConfigured) {
          await TransportManager.configure();
          lastInitializeError = undefined;
        }
      } finally {
        cleanupPollAbort();
      }

      if (timedOut || pollSettled || abort()) {
        return;
      }
      pollSettled = true;
      clearPollTimer();

      const env = DataManager.getSettings('env');
      let device: Device | undefined;
      try {
        if (DataManager.isBleConnect(env)) {
          device = initDeviceForBle(method);
        } else {
          device = initDevice(method);
        }

        if (device) {
          if (timer) {
            clearTimeout(timer);
          }

          /**
           * Bluetooth should call initialize here
           */
          if (DataManager.isBleConnect(env)) {
            if (abort()) {
              return;
            }
            // One generation per public ensureConnected() call, not per poll
            // iteration. A later poll must not clear a user cancel.
            if (tryCount === 1) {
              device.beginConnectionAttempt();
            }
            await connectDeviceForBle(method, device, abortSignal);
          }
          resolve(device);
          return;
        }
        if (
          !DataManager.isBleConnect(env) &&
          TransportManager.transport?.hasDeniedUsbPermission?.()
        ) {
          reject(
            ERRORS.TypedError(HardwareErrorCode.WebUsbDeviceAccessError, 'USB permission denied')
          );
          return;
        }
      } catch (error) {
        Log.debug('device error: ', error);
        if (error.errorCode === HardwareErrorCode.BleUnavailableWhileUsbConnected) {
          reject(error);
          return;
        }
        if (isProtocolV2LinkDisabledError(error)) {
          reject(
            ERRORS.TypedError(HardwareErrorCode.BleUnavailableWhileUsbConnected, undefined, {
              failureCode: error.failureCode,
              firmwareMessage: error.firmwareMessage,
            })
          );
          return;
        }
        if ([HardwareErrorCode.BleCharacteristicNotifyChangeFailure].includes(error.errorCode)) {
          postMessage(createUiMessage(UI_REQUEST.BLUETOOTH_CHARACTERISTIC_NOTIFY_CHANGE_FAILURE));
        }
        if (
          [
            HardwareErrorCode.BlePoweredOff,
            HardwareErrorCode.BleUnsupported,
            HardwareErrorCode.BlePermissionError,
            HardwareErrorCode.BleLocationError,
            HardwareErrorCode.BleLocationServicesDisabled,
            HardwareErrorCode.BleDeviceNotBonded,
            HardwareErrorCode.BleDeviceBondError,
            HardwareErrorCode.BleDeviceBondedCanceled,
            // A stale host bond after a device wipe is a terminal recovery
            // signal: retrying cannot repair it and the App must show the
            // re-pair guidance instead of a generic connect timeout.
            HardwareErrorCode.BlePeerRemovedPairingInformation,
            HardwareErrorCode.BleBondInvalid,
            HardwareErrorCode.BleCharacteristicNotifyError,
            HardwareErrorCode.BleTimeoutError,
            // A transport setup reset must also stop this outer poll.
            HardwareErrorCode.PollingTimeout,
            HardwareErrorCode.BleWriteCharacteristicError,
            HardwareErrorCode.BleAlreadyConnected,
            HardwareErrorCode.FirmwareUpdateLimitOneDevice,
            HardwareErrorCode.SelectDevice,
            HardwareErrorCode.DeviceDetectInBootloaderMode,
            HardwareErrorCode.BleCharacteristicNotifyChangeFailure,
            HardwareErrorCode.BridgeNeedsPermission,
            HardwareErrorCode.WebUsbDeviceAccessError,
            HardwareErrorCode.TransportProtocolProbeFailed,
            HardwareErrorCode.TransportProtocolMismatch,
            HardwareErrorCode.DeviceInterruptedFromUser,
            HardwareErrorCode.CallQueueActionCancelled,
          ].includes(error.errorCode) ||
          ((env === 'react-native' ||
            (env === 'react-native-combined' &&
              (device?.originalDescriptor?.commType
                ? isBleCommType(device.originalDescriptor.commType)
                : DataManager.isBleConnect(env)))) &&
            [HardwareErrorCode.BleDeviceDisconnected, HardwareErrorCode.PollingTimeout].includes(
              error.errorCode
            )) ||
          isDeviceIdentityMismatchError(error)
        ) {
          reject(error);
          return;
        }
      }

      if (tryCount > MAX_RETRY_COUNT) {
        if (timer) {
          clearTimeout(timer);
        }
        Log.debug('EnsureConnected get to max try count, will return: ', tryCount);
        const preserveWebUsbInitError =
          DataManager.isBrowserWebUsb(env) || DataManager.isDesktopWebUsb(env);
        const needsPermissionPrompt =
          DataManager.isBrowserWebUsb(env) && !method.payload?.skipWebDevicePrompt;
        const fallbackError = needsPermissionPrompt
          ? ERRORS.TypedError(HardwareErrorCode.WebDeviceNotFoundOrNeedsPermission)
          : ERRORS.TypedError(HardwareErrorCode.DeviceNotFound);
        const errorToReject =
          preserveWebUsbInitError && lastInitializeError ? lastInitializeError : fallbackError;
        // Only ask the host for a WebUSB grant when the failure is actually
        // "not found / needs permission". A preserved initialize error must
        // not fire that prompt with a different public code.
        if (needsPermissionPrompt && errorToReject === fallbackError) {
          postMessage(createUiMessage(UI_REQUEST.WEB_DEVICE_PROMPT_ACCESS_PERMISSION));
        }
        reject(errorToReject);
        return;
      }

      if (abort()) {
        return;
      }

      // eslint-disable-next-line no-promise-executor-return
      return setTimeout(() => resolve(poll(time * 1.5)), time);
    });
  // pollingManager.start(connectId) already registered this pollingId as active
  return poll();
};

export const cancel = (context: CoreContext, connectId?: string) => {
  const { requestQueue, setPrePendingCallPromise } = context;
  if (connectId) {
    try {
      // let device;
      // if (DataManager.isBleConnect(env)) {
      //   device = initDeviceForBle({ connectId } as BaseMethod);
      // } else {
      //   device = initDevice({ connectId } as BaseMethod);
      // }
      // setPrePendingCallPromise(device?.interruptionFromUser());
      // requestQueue.abortRequestsByConnectId(connectId);

      // cancel callback tasks
      requestQueue.cancelCallbackTasks(connectId);

      const requestIds = requestQueue.getRequestTasksIdByConnectId(connectId);
      Log.debug(
        `Cancel Api connect requestQueues: length:${requestIds.length} requestIds:${requestIds.join(
          ','
        )}`
      );
      // Abort before rejecting: rejectRequest releases the task and would make
      // its AbortController unreachable to an in-flight method loop.
      // Match both the requested connectId and a device selected internally by the
      // method, such as Desktop WebUSB firmwareUpdateV4.
      requestQueue.abortRequestsByConnectId(connectId);
      const canceledDevices: Device[] = [];
      const interruptDevice = (device: Device | undefined, deviceConnectId: string) => {
        if (!device || canceledDevices.includes(device)) {
          return;
        }
        setPrePendingCallPromise(deviceConnectId, device.interruptionFromUser());
        canceledDevices.push(device);
      };
      for (const requestId of requestIds) {
        const task = requestQueue.getTask(requestId);
        Log.debug('Cancel Api connect task: ', getSafeLogTask(task));
        if (task) {
          // During ensureConnected the method has a connectId but device is
          // assigned only after the poll succeeds. Interrupt the cached BLE
          // Device so an in-flight acquire/initialize cannot finish.
          interruptDevice(task.method?.device, connectId);
          interruptDevice(deviceCacheMap.get(connectId), connectId);
          requestQueue.rejectRequest(
            requestId,
            ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled)
          );
        }
      }
      interruptDevice(deviceCacheMap.get(connectId), connectId);
      pollingManager.stop(connectId);
    } catch (e) {
      Log.error('Cancel API Error: ', e);
    }
  } else {
    const env = DataManager.getSettings('env');
    // Abort every method before rejecting its queue task. Non-BLE methods also
    // use the signal to stop recovery loops after the public promise is rejected.
    requestQueue.abortAllRequests();
    if (DataManager.isBleConnect(env) || env === 'react-native-combined') {
      Log.debug('Cancel Api all _deviceList: ');
      const canceledDevices: Device[] = [];
      const interruptDevice = (device?: Device, deviceConnectId?: string) => {
        if (!device || canceledDevices.includes(device)) {
          return;
        }
        const resolvedConnectId =
          deviceConnectId || device.originalDescriptor?.id || device.mainId || undefined;
        if (resolvedConnectId) {
          requestQueue.cancelCallbackTasks(resolvedConnectId);
        }
        const interruption = device.interruptionFromUser();
        if (resolvedConnectId) {
          setPrePendingCallPromise(resolvedConnectId, interruption);
        } else {
          interruption.catch(() => undefined);
        }
        canceledDevices.push(device);
      };
      for (const requestId of requestQueue.getRequestTasksId()) {
        const task = requestQueue.getTask(requestId);
        Log.debug('Cancel Api connect task: ', getSafeLogTask(task));
        if (task) {
          const taskConnectId = task.method?.connectId;
          interruptDevice(task.method?.device, taskConnectId);
          if (taskConnectId) {
            interruptDevice(deviceCacheMap.get(taskConnectId), taskConnectId);
            pollingManager.stop(taskConnectId);
          }
          requestQueue.rejectRequest(
            requestId,
            ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled)
          );
        }
      }
      deviceCacheMap.forEach((device, cacheConnectId) => interruptDevice(device, cacheConnectId));
      if (env === 'react-native-combined') {
        _deviceList?.allDevices().forEach(device => {
          if (device.hasDeviceAcquire()) {
            interruptDevice(device);
          }
        });
      }
      pollingManager.stopAll();
    } else {
      _deviceList?.allDevices().forEach(device => {
        Log.debug('device: ', device, ' device.hasDeviceAcquire: ', device.hasDeviceAcquire());
        if (device.hasDeviceAcquire()) {
          device?.interruptionFromUser();
        }
      });

      requestQueue.getRequestTasksId().forEach(requestId => {
        requestQueue.rejectRequest(
          requestId,
          ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled)
        );
      });
    }
  }

  cleanup(context.uiPromises, connectId);
  if (context.isActive() && (!connectId || context.uiPromises.length === 0)) {
    closePopup();
  }
};

const checkPassphraseEnableState = (method: BaseMethod, features?: Features) => {
  if (!method.useDevicePassphraseState) return;

  const passphraseProtection = method.device
    ? method.device.getCurrentPassphraseProtection()
    : features?.passphraseProtection;

  if (passphraseProtection === true) {
    const hasNoPassphraseState =
      method.payload.passphraseState == null || method.payload.passphraseState === '';
    const shouldRequirePassphrase =
      !method.payload.useEmptyPassphrase && !method.payload.skipPassphraseCheck;

    if (hasNoPassphraseState && shouldRequirePassphrase) {
      DevicePool.clearDeviceCache(method.payload.connectId);
      throw ERRORS.TypedError(HardwareErrorCode.DeviceOpenedPassphrase);
    }
  }

  if (passphraseProtection === false && method.payload.passphraseState) {
    DevicePool.clearDeviceCache(method.payload.connectId);
    throw ERRORS.TypedError(HardwareErrorCode.DeviceNotOpenedPassphrase);
  }
};

const shouldCheckPassphraseState = (method: BaseMethod, device: Device) => {
  if (!method.useDevicePassphraseState) return false;

  if (device.isProtocolV2() && method.payload?.useEmptyPassphrase === true) {
    return true;
  }

  return device.hasUsePassphrase();
};

const cleanup = (uiPromises: PendingUiPromises, connectId?: string) => {
  const pendingUiPromises = connectId
    ? uiPromises.filter(
        uiPromise =>
          uiPromise.data?.mainId === connectId || uiPromise.data?.getConnectId() === connectId
      )
    : uiPromises.splice(0);
  if (connectId) {
    pendingUiPromises.forEach(promise => removeUiPromise(uiPromises, promise));
  }
  rejectUiPromises(
    pendingUiPromises,
    ERRORS.TypedError(HardwareErrorCode.ActionCancelled, 'UI request was cancelled')
  );
};

const removeDeviceListener = (device: Device) => {
  device.removeAllListeners();
};

/**
 * Force close popup
 */
const closePopup = () => {
  postMessage(createUiMessage(UI_REQUEST.CLOSE_UI_WINDOW));
};

const onDeviceConnectHandler = (device: Device) => {
  const deviceObject = device.toMessageObject();
  if (!deviceObject) return;
  postMessage(createDeviceMessage(DEVICE.CONNECT, { device: deviceObject }));
};

const onDeviceDisconnectHandler = (device: Device) => {
  device.clearPreInitialized();
  const deviceObject = device.toDisconnectMessageObject();
  if (!deviceObject) return;
  postMessage(createDeviceMessage(DEVICE.DISCONNECT, { device: deviceObject }));
};

const onTransportDeviceDisconnectHandler = (event: TransportDeviceDisconnectEvent) => {
  const device =
    deviceCacheMap.get(event.connectId) ??
    DevicePool.devicesCache[event.connectId] ??
    DevicePool.getDeviceByPath(event.connectId);
  if (!device) {
    Log.debug('Ignoring transport disconnect for an unknown device:', event.connectId);
    return;
  }

  device.markTransportDisconnected();
  DevicePool.emitter.emit(DEVICE.DISCONNECT, device);
};

const onDevicePinHandler = (
  context: UiRequestContext,
  ...[device, type, callback]: DeviceEvents['pin']
) => {
  Log.log('request Input PIN');
  // create ui promise
  const uiPromise = createUiPromise(context, UI_RESPONSE.RECEIVE_PIN, device);
  // request pin view
  context.postUiMessage(
    createUiMessage(UI_REQUEST.REQUEST_PIN, {
      device: device.toMessageObject() as unknown as KnownDevice,
      type,
      responseCorrelation: uiPromise.responseCorrelation,
    })
  );
  consumeUiPromise(
    uiPromise.promise,
    uiResp => callback(null, uiResp.payload),
    error => callback(error, '')
  );
};

export const onDeviceButtonHandler = (...[device, request]: [...DeviceEvents['button']]) => {
  postMessage(createDeviceMessage(DEVICE.BUTTON, { ...request, device: device.toMessageObject() }));

  if (request.code === 'ButtonRequest_PinEntry' || request.code === 'ButtonRequest_AttachPin') {
    Log.log('request Confirm Input PIN or Attach PIN');
    postMessage(
      createUiMessage(UI_REQUEST.REQUEST_PIN, {
        device: device.toMessageObject() as KnownDevice,
        type: request.code,
      })
    );
  } else {
    Log.log('request Confirm Button');
    postMessage(createUiMessage(UI_REQUEST.REQUEST_BUTTON, { device: device.toMessageObject() }));
  }
};

const onDeviceFeaturesHandler = (...[_, features]: [...DeviceEvents['features']]) => {
  postMessage(createDeviceMessage(DEVICE.FEATURES, { ...features }));
};

const onDeviceStateHandler = (...[_, stateEvent]: [...DeviceEvents['state']]) => {
  postMessage(createDeviceMessage(DEVICE.STATE, stateEvent));
};

const onDevicePassphraseHandler = (
  context: UiRequestContext,
  ...[device, requestPayload, callback]: DeviceEvents['passphrase']
) => {
  Log.debug('onDevicePassphraseHandler');
  const uiPromise = createUiPromise(context, UI_RESPONSE.RECEIVE_PASSPHRASE, device);
  context.postUiMessage(
    createUiMessage(UI_REQUEST.REQUEST_PASSPHRASE, {
      device: device.toMessageObject() as KnownDevice,
      passphraseState: device.passphraseState,
      existsAttachPinUser: requestPayload.existsAttachPinUser,
      deviceOnly: requestPayload.deviceOnly,
      source: requestPayload.source,
      reason: requestPayload.reason,
      expectedPassphraseState: requestPayload.expectedPassphraseState,
      ...(requestPayload.interaction ? { interaction: requestPayload.interaction } : {}),
      responseCorrelation: uiPromise.responseCorrelation,
    })
  );
  consumeUiPromise(
    uiPromise.promise,
    uiResp => {
      const { value, passphraseOnDevice, save, attachPinOnDevice } = uiResp.payload;
      callback({
        passphrase: value.normalize('NFKD'),
        passphraseOnDevice,
        attachPinOnDevice,
        cache: save,
      });
    },
    error => callback({}, error)
  );
};

const onEmptyPassphraseHandler = (...[_, , callback]: DeviceEvents['passphrase']) => {
  Log.debug('onEmptyPassphraseHandler');
  // send as PassphrasePromptResponse
  callback({ passphrase: '' });
};

const onEnterPassphraseOnDeviceHandler = (
  ...[device, requestPayload]: [...DeviceEvents['passphrase_on_device']]
) => {
  postMessage(
    createUiMessage(UI_REQUEST.REQUEST_PASSPHRASE_ON_DEVICE, {
      device: device.toMessageObject() as KnownDevice,
      passphraseState: device.passphraseState,
      source: requestPayload?.source,
      reason: requestPayload?.reason,
      ...(requestPayload?.interaction ? { interaction: requestPayload.interaction } : {}),
    })
  );
};

const onEnterAttachPinOnDeviceHandler = (
  ...[device, requestPayload]: [...DeviceEvents['attach_pin_on_device']]
) => {
  postMessage(
    createUiMessage(UI_REQUEST.REQUEST_PIN, {
      device: device.toMessageObject() as KnownDevice,
      type: 'ButtonRequest_AttachPin',
      source: requestPayload?.source,
      reason: requestPayload?.reason,
      ...(requestPayload?.interaction ? { interaction: requestPayload.interaction } : {}),
    })
  );
};

const onEnterPinOnDeviceHandler = (
  ...[device, pinType, metadata]: [...DeviceEvents['pin_on_device']]
) => {
  postMessage(
    createUiMessage(UI_REQUEST.REQUEST_PIN, {
      device: device.toMessageObject() as KnownDevice,
      type:
        pinType === DeviceSessionPinType.AttachToPin
          ? 'ButtonRequest_AttachPin'
          : 'ButtonRequest_PinEntry',
      source: metadata?.source,
      reason: metadata?.reason,
      deviceOnly: metadata?.deviceOnly ?? true,
      completion: metadata?.completion,
      method: metadata?.method,
      page: metadata?.page,
      operation: metadata?.operation,
      ...(metadata?.interaction ? { interaction: metadata.interaction } : {}),
    })
  );
};

const onPinOnDeviceCompleteHandler = (
  ...[_, metadata]: [...DeviceEvents['pin_on_device_complete']]
) => {
  postMessage(createUiMessage(UI_REQUEST.CLOSE_UI_PIN_WINDOW, metadata));
};

const onSelectDeviceInBootloaderForWebDeviceHandler = (
  context: UiRequestContext,
  ...[device, callback]: [...DeviceEvents['select_device_in_bootloader_for_web_device']]
) => {
  Log.debug('onSelectDeviceInBootloaderForWebDeviceHandler');
  const uiPromise = createUiPromise(
    context,
    UI_RESPONSE.SELECT_DEVICE_IN_BOOTLOADER_FOR_WEB_DEVICE,
    device
  );
  context.postUiMessage(
    createUiMessage(UI_REQUEST.REQUEST_DEVICE_IN_BOOTLOADER_FOR_WEB_DEVICE, {
      device: device.toMessageObject() as KnownDevice,
    })
  );
  consumeUiPromise(
    uiPromise.promise,
    uiResp => callback(null, uiResp.payload.deviceId),
    error => callback(error, '')
  );
};

const onSelectDeviceForSwitchFirmwareWebDeviceHandler = (
  context: UiRequestContext,
  ...[device, callback]: [...DeviceEvents['select_device_for_switch_firmware_web_device']]
) => {
  Log.debug('onSelectDeviceForSwitchFirmwareWebDeviceHandler');
  const uiPromise = createUiPromise(
    context,
    UI_RESPONSE.SELECT_DEVICE_FOR_SWITCH_FIRMWARE_WEB_DEVICE,
    device
  );
  context.postUiMessage(
    createUiMessage(UI_REQUEST.REQUEST_DEVICE_FOR_SWITCH_FIRMWARE_WEB_DEVICE, {
      device: device.toMessageObject() as KnownDevice,
    })
  );
  consumeUiPromise(
    uiPromise.promise,
    uiResp => callback(null, uiResp.payload.deviceId),
    error => callback(error, '')
  );
};

/**
 * Emit message to listener (parent).
 * Clear method reference from _callMethods
 * @param {CoreMessage} message
 * @returns {void}
 * @memberof Core
 */
const postMessage = (message: CoreMessage) => {
  if (!_core) {
    return;
  }
  _core.emit(CORE_EVENT, message);
};

function matchesUiResponse<T extends UiPromiseResponse['type']>(
  response: UiPromiseResponse,
  event: T
): response is Extract<UiPromiseResponse, { type: T }> {
  return response.type === event;
}

const createUiPromise = <T extends UiPromiseResponse['type']>(
  context: UiRequestContext,
  promiseEvent: T,
  device: Device
) => {
  const uiPromise: UiPromise<T> = createDeferred(promiseEvent, device);
  if (!context.isActive()) {
    uiPromise.reject(ERRORS.TypedError(HardwareErrorCode.NotInitialized));
    return uiPromise;
  }
  if (
    device &&
    (promiseEvent === UI_RESPONSE.RECEIVE_PIN || promiseEvent === UI_RESPONSE.RECEIVE_PASSPHRASE)
  ) {
    const publicDeviceId = device.toMessageObject()?.deviceId;
    uiPromise.responseCorrelation = {
      interactionId: generateInstanceId('UiResponse', device.sdkInstanceId),
      deviceId: publicDeviceId || device.instanceId,
    };
  }
  context.uiPromises.push({
    ...uiPromise,
    resolve: response => {
      if (matchesUiResponse(response, promiseEvent)) uiPromise.resolve(response);
    },
  });

  return uiPromise;
};

const removeUiPromise = (uiPromises: PendingUiPromises, promise: PendingUiPromises[number]) => {
  const index = uiPromises.indexOf(promise);
  if (index !== -1) uiPromises.splice(index, 1);
};

export default class Core extends EventEmitter {
  private tracingContext: SdkTracingContext;

  public readonly sdkInstanceId: string;

  private requestQueue = new RequestQueue();

  private uiPromises: PendingUiPromises = [];

  private transportGeneration = 0;

  private teardownCancelCounter = 0;

  getOwnedUsbDeviceIdentity(descriptor: Parameters<typeof getOwnedUsbDeviceIdentity>[0]) {
    return getOwnedUsbDeviceIdentity(descriptor, this.requestQueue);
  }

  private disposePromise?: Promise<void>;

  // background task
  private prePendingCallPromises = new Map<string, Promise<void>>();

  private methodSynchronize = getSynchronize();

  constructor() {
    super();
    this.tracingContext = createSdkTracingContext();
    this.sdkInstanceId = this.tracingContext.sdkInstanceId;
    Log.debug(`[Core] Created SDK instance: ${this.sdkInstanceId}`);
  }

  private getCoreContext() {
    const generation = this.transportGeneration;
    const isContextActive = () => this.isActive() && this.transportGeneration === generation;
    return {
      sdkInstanceId: this.sdkInstanceId,
      tracingContext: this.tracingContext,
      requestQueue: this.requestQueue,
      uiPromises: this.uiPromises,
      isActive: isContextActive,
      postUiMessage: (message: CoreMessage) => {
        if (isContextActive()) this.emit(CORE_EVENT, message);
      },
      methodSynchronize: this.methodSynchronize,
      getPrePendingCallPromise: (connectId: string) => this.prePendingCallPromises.get(connectId),
      setPrePendingCallPromise: (connectId: string, promise?: Promise<void>) => {
        if (!isContextActive()) {
          return;
        }
        if (!promise) {
          this.prePendingCallPromises.delete(connectId);
          return;
        }
        const previous = this.prePendingCallPromises.get(connectId);
        const cleanupPromise =
          previous && previous !== promise
            ? Promise.all([previous, promise]).then(() => undefined)
            : promise;
        this.prePendingCallPromises.set(connectId, cleanupPromise);
        // cancel() is fire-and-forget. Observe failures immediately, while
        // preserving the rejected barrier for the next caller's safety check.
        cleanupPromise.catch(error => {
          Log.warn('Device cancellation cleanup failed', { errorCode: error?.errorCode });
        });
      },
      removePrePendingCallPromise: (connectId: string, promise: Promise<void>) => {
        if (this.prePendingCallPromises.get(connectId) === promise) {
          this.prePendingCallPromises.delete(connectId);
        }
      },
      // callback 任务管理
      registerCallbackTask: (connectId: string, callbackPromise: Deferred<any>) => {
        this.requestQueue.registerPendingCallbackTask(connectId, callbackPromise);
      },
      waitForCallbackTasks: (connectId: string, exceptTask?: Deferred<void>) =>
        this.requestQueue.waitForPendingCallbackTasks(connectId, exceptTask),
      cancelCallbackTasks: (connectId: string) => this.requestQueue.cancelCallbackTasks(connectId),
    };
  }

  private isActive() {
    return !this.disposePromise && (_core ? _core === this : !runtimeCores.has(this));
  }

  async handleMessage(message: CoreMessage) {
    if (!this.isActive()) {
      throw ERRORS.TypedError(HardwareErrorCode.NotInitialized);
    }
    switch (message.type) {
      case UI_RESPONSE.RECEIVE_PIN:
      case UI_RESPONSE.RECEIVE_PASSPHRASE:
      case UI_RESPONSE.SELECT_DEVICE_IN_BOOTLOADER_FOR_WEB_DEVICE:
      case UI_RESPONSE.SELECT_DEVICE_FOR_SWITCH_FIRMWARE_WEB_DEVICE: {
        const uiPromise = findUiPromiseForResponse(this.uiPromises, message);
        if (uiPromise) {
          Log.log('receive UI Response: ', message.type);
          uiPromise.resolve(message);
          removeUiPromise(this.uiPromises, uiPromise);
        } else if (
          message.type === UI_RESPONSE.RECEIVE_PIN ||
          message.type === UI_RESPONSE.RECEIVE_PASSPHRASE
        ) {
          Log.warn('Ignored unmatched or ambiguous sensitive UI response:', message.type);
        }
        break;
      }

      case UI_REQUEST.BLUETOOTH_UNSUPPORTED:
      case UI_REQUEST.BLUETOOTH_POWERED_OFF:
      case UI_REQUEST.BLUETOOTH_PERMISSION:
      case UI_REQUEST.BLUETOOTH_CHARACTERISTIC_NOTIFY_CHANGE_FAILURE:
      case UI_REQUEST.LOCATION_PERMISSION:
      case UI_REQUEST.LOCATION_SERVICE_PERMISSION: {
        postMessage(message);
        break;
      }

      case IFRAME.CALL: {
        const cancelMark = this.teardownCancelCounter;
        while (transportSwitchTeardown) {
          // Wait for an in-progress transport switch teardown to finish so new calls
          // (including discovery calls bypassing requestQueue) never hit the outgoing transport.
          await transportSwitchTeardown.promise;
          if (!this.isActive()) {
            throw ERRORS.TypedError(HardwareErrorCode.NotInitialized);
          }
          if (this.teardownCancelCounter !== cancelMark) {
            return {
              ...createErrorMessage(ERRORS.TypedError(HardwareErrorCode.ActionCancelled)),
              payload: {
                ...createErrorMessage(ERRORS.TypedError(HardwareErrorCode.ActionCancelled)).payload,
                connectId: message.payload?.connectId ?? '',
                deviceId: message.payload?.deviceId ?? '',
              },
            };
          }
        }
        const logBlockLabel = getLogBlockLabel(message);
        Log.log(
          formatLogMethodLabel(`[${Date.now()}][CALL_API]`, logBlockLabel),
          getSafeLogPayload(message, logBlockLabel)
        );
        const response = await callAPI(this.getCoreContext(), message);
        const { success, payload } = response;
        Log.log(
          formatLogMethodLabel(`[${Date.now()}][CALL_API_RESPONSE]`, logBlockLabel),
          getSafeLogPayload(response, logBlockLabel)
        );
        if (success) {
          return response;
        }

        return {
          ...response,
          payload: {
            ...payload,
            connectId: message.payload?.connectId ?? '',
            deviceId: message.payload?.deviceId ?? '',
          },
        };
      }
      case IFRAME.CANCEL: {
        Log.log('cancel API: ', message);
        this.teardownCancelCounter += 1;
        cancel(this.getCoreContext(), message.payload.connectId);
        break;
      }
      case IFRAME.CALLBACK: {
        Log.log('callback message: ', getSafeLogPayload(message));
        postMessage(message);
        break;
      }
      default:
        break;
    }
    return Promise.resolve(message);
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.disposeResources();
    }
    return this.disposePromise;
  }

  private abortAndRejectAllRequests() {
    this.requestQueue.abortAllRequests();
    this.requestQueue.getRequestTasksId().forEach(requestId => {
      this.requestQueue.rejectRequest(
        requestId,
        ERRORS.TypedError(HardwareErrorCode.CallQueueActionCancelled)
      );
    });
  }

  private async disposeResources(): Promise<void> {
    Log.debug(`[Core] Disposing SDK instance: ${this.sdkInstanceId}`);
    if ((_core && _core !== this) || (runtimeCores.has(this) && _core !== this)) {
      // A superseded instance owns its queue, never the current runtime's shared resources.
      this.abortAndRejectAllRequests();
      cleanup(this.uiPromises);
      this.prePendingCallPromises.clear();
      this.removeAllListeners();
      cleanupSdkInstance(this.sdkInstanceId);
      return;
    }
    transportSwitchGeneration += 1;
    pendingTransportSwitch = Promise.resolve();
    transportSwitchTeardown?.resolve();
    transportSwitchTeardown = undefined;
    pollingManager.stopAll();
    this.abortAndRejectAllRequests();
    cleanup(this.uiPromises);

    _connector?.stop();
    let transportCleanup: Promise<void>;
    try {
      transportCleanup = Promise.resolve(TransportManager.getTransport()?.stop?.()).catch(error => {
        Log.warn('[Core] Transport cleanup failed:', error);
      });
    } catch (error) {
      Log.warn('[Core] Transport cleanup failed:', error);
      transportCleanup = Promise.resolve();
    }

    // Preserve synchronous dispose semantics for in-memory state and listeners.
    _deviceList = undefined;
    _connector = undefined;
    TransportManager.plugin = null;
    DevicePool.dispose();
    deviceCacheMap.clear();
    preWarmInflight.clear();
    preWarmDoneAt.clear();
    preConnectCache = { passphraseState: undefined };
    this.prePendingCallPromises.clear();
    this.removeAllListeners();
    cleanupSdkInstance(this.sdkInstanceId);
    DataManager.setActiveCommType(undefined);
    if (_core === this) _core = undefined;

    // Transports, especially Node USB, may release native handles asynchronously.
    await transportCleanup;
  }

  resetForTransportSwitch() {
    this.transportGeneration += 1;
    this.abortAndRejectAllRequests();
    cleanup(this.uiPromises);
    // Replace the array so a late finally() from a pre-switch call only cleans its own
    // detached list and cannot cancel UI waiters registered after the switch.
    this.uiPromises = [];
    this.prePendingCallPromises.clear();
  }
}

export const initCore = () => {
  transportSwitchGeneration += 1;
  pendingTransportSwitch = Promise.resolve();
  transportSwitchTeardown?.resolve();
  transportSwitchTeardown = undefined;
  const core = new Core();
  runtimeCores.add(core);
  _core = core;
  return core;
};

export const initConnector = () => {
  _connector = new DeviceConnector();
  DevicePool.emitter.removeListener(DEVICE.CONNECT, onDeviceConnectHandler);
  DevicePool.emitter.removeListener(DEVICE.DISCONNECT, onDeviceDisconnectHandler);
  DevicePool.emitter.removeListener(
    TRANSPORT_EVENT.DEVICE_DISCONNECT,
    onTransportDeviceDisconnectHandler
  );
  DevicePool.emitter.on(DEVICE.CONNECT, onDeviceConnectHandler);
  DevicePool.emitter.on(DEVICE.DISCONNECT, onDeviceDisconnectHandler);
  DevicePool.emitter.on(TRANSPORT_EVENT.DEVICE_DISCONNECT, onTransportDeviceDisconnectHandler);
  return _connector;
};

const initTransport = (Transport: any, plugin?: LowlevelTransportSharedPlugin) => {
  TransportManager.setTransport(Transport, plugin);
};

export const init = async (
  settings: ConnectSettings,
  Transport: any,
  plugin?: LowlevelTransportSharedPlugin,
  signal?: AbortSignal
) => {
  try {
    if (signal?.aborted) return undefined;
    transportSwitchGeneration += 1;
    pendingTransportSwitch = Promise.resolve();
    transportSwitchTeardown?.resolve();
    transportSwitchTeardown = undefined;
    await DataManager.load(settings, signal);
    if (signal?.aborted) return undefined;
    initTransport(Transport, plugin);
    enableLog(DataManager.getSettings('debug'));
    const env = DataManager.getSettings('env');
    if (env !== 'react-native' && env !== 'react-native-usb' && env !== 'react-native-combined') {
      setLoggerPostMessage(postMessage);
    }
    initCore();
    initConnector();

    return _core;
  } catch (error) {
    Log.error('core init', error);
    throw error;
  }
};

type TransportSwitchOptions = {
  env: ConnectSettings['env'];
  plugin?: LowlevelTransportSharedPlugin;
} & (
  | { Transport: any; loadTransport?: never; owner?: never }
  | {
      Transport?: never;
      loadTransport: () => Promise<new (...args: never[]) => unknown>;
      owner: Core;
    }
);

export const switchTransport = ({
  env,
  Transport,
  plugin,
  loadTransport,
  owner,
}: TransportSwitchOptions) => {
  const generation = transportSwitchGeneration;
  const assertCurrent = () => {
    if (generation !== transportSwitchGeneration || (owner && owner !== _core)) {
      throw ERRORS.TypedError(HardwareErrorCode.NotInitialized);
    }
  };
  // Preserve request order while native transport cleanup is pending.
  const switching = pendingTransportSwitch
    .catch(() => undefined)
    .then(async () => {
      assertCurrent();
      if (env === 'lowlevel' && !plugin) {
        throw ERRORS.TypedError(
          HardwareErrorCode.TransportNotConfigured,
          'Lowlevel transport must have plugin'
        );
      }
      const nextTransport = loadTransport
        ? await loadTransport().catch((error: unknown) => {
            assertCurrent();
            throw error;
          })
        : Transport;
      assertCurrent();
      if (typeof nextTransport !== 'function') {
        throw ERRORS.TypedError(
          HardwareErrorCode.TransportNotConfigured,
          'Transport constructor is not available'
        );
      }
      const teardown = createDeferred<void>();
      transportSwitchTeardown = teardown;
      try {
        pollingManager.stopAll();
        _core?.resetForTransportSwitch();
        _connector?.stop();
        await TransportManager.getTransport()?.stop?.();
        assertCurrent();
        DataManager.updateEnv(env);
        TransportManager.setTransport(nextTransport, plugin);
        _deviceList = undefined;
        DevicePool.resetState();
        deviceCacheMap.clear();
        preWarmInflight.clear();
        preWarmDoneAt.clear();
        preConnectCache = { passphraseState: undefined };
        _connector = undefined;
        initConnector();
      } finally {
        if (transportSwitchTeardown === teardown) {
          transportSwitchTeardown = undefined;
        }
        teardown.resolve();
      }
    });
  pendingTransportSwitch = switching;
  return switching;
};
