import { getFirmwareUpdateCapabilities } from './api/firmware/FirmwareUpdateCapabilities';
import {
  prepareFirmwareUpdatePlan,
  validateFirmwareUpdatePreparedPlan,
} from './api/firmware/FirmwareUpdatePreparedPlan';
import {
  getFirmwareUpdateHostBindingGeneration,
  registerFirmwareUpdateHostBinding,
  unregisterFirmwareUpdateHostBinding,
} from './api/firmware/FirmwareHostBinding';

import type { HardwareConnectProtocol } from '@onekeyfe/hd-shared';
import type { EventEmitter } from 'events';
import type { CallMethod } from './events';
import type { Unsuccessful } from './types';
import type { CoreApi } from './types/api';
import type { AllNetworkAddress } from './types/api/allNetworkGetAddress';

type CallbackFunction = (data?: any, error?: Unsuccessful) => void;

const callbackManager = new Map<string, CallbackFunction>();

const generateCallbackId = () =>
  `callback_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;

const registerCallback = (id: string, callback: CallbackFunction) => {
  callbackManager.set(id, callback);
};

const executeCallback = (id: string, ...args: any[]) => {
  const callback = callbackManager.get(id);
  if (callback) {
    callback(...args);
  }
};

const cleanupCallback = (id: string) => {
  callbackManager.delete(id);
};

export { executeCallback, cleanupCallback };

export interface InjectApi {
  call: CallMethod;
  eventEmitter: EventEmitter;
  init: CoreApi['init'];
  updateSettings: CoreApi['updateSettings'];
  dispose: CoreApi['dispose'];
  uiResponse: CoreApi['uiResponse'];
  cancel: CoreApi['cancel'];
  switchTransport: CoreApi['switchTransport'];
}

const normalizeConnectId = (connectId: string) => connectId.trim().toLowerCase();

/**
 * Keeps verified protocols isolated per transport endpoint and injects them at
 * the single public call boundary, including APIs that do not expose params.
 */
export const createProtocolAwareCall = (rawCall: CoreApi['call']) => {
  const protocolByConnectId = new Map<string, HardwareConnectProtocol>();

  const setDeviceConnectProtocol: CoreApi['setDeviceConnectProtocol'] = (
    connectId,
    connectProtocol
  ) => {
    const normalizedConnectId = normalizeConnectId(connectId);
    if (!normalizedConnectId) return;
    if (connectProtocol) {
      protocolByConnectId.set(normalizedConnectId, connectProtocol);
    } else {
      protocolByConnectId.delete(normalizedConnectId);
    }
  };

  const call: CoreApi['call'] = params => {
    if (!params || typeof params !== 'object') {
      return rawCall(params);
    }

    const connectId = typeof params.connectId === 'string' ? params.connectId : undefined;
    const boundProtocol = connectId
      ? protocolByConnectId.get(normalizeConnectId(connectId))
      : undefined;
    if (
      boundProtocol &&
      params.connectProtocol === undefined &&
      params.forceProtocolDetection !== true
    ) {
      return rawCall({ ...params, connectProtocol: boundProtocol });
    }
    return rawCall(params);
  };

  return { call, setDeviceConnectProtocol };
};

export const inject = ({
  call,
  cancel,
  dispose,
  eventEmitter,
  init,
  updateSettings,
  switchTransport,
  uiResponse,
}: InjectApi): CoreApi => {
  const protocolAwareCall = createProtocolAwareCall(call);
  const api: CoreApi = {
    on: <T extends string, P extends (...args: any[]) => any>(type: T, fn: P) => {
      eventEmitter.on(type, fn);
    },

    emit: () => {},

    off: (type, fn) => {
      eventEmitter.removeListener(type, fn);
    },

    removeAllListeners: type => {
      eventEmitter.removeAllListeners(type);
    },

    init,

    call: protocolAwareCall.call,

    setDeviceConnectProtocol: protocolAwareCall.setDeviceConnectProtocol,

    dispose: async () => {
      unregisterFirmwareUpdateHostBinding();
      await dispose();
    },

    uiResponse,

    cancel,

    updateSettings,

    switchTransport,

    ...createCoreApi(protocolAwareCall.call),
  };
  return api;
};

export const createCoreApi = (
  call: CoreApi['call']
): Omit<
  CoreApi,
  | 'on'
  | 'off'
  | 'emit'
  | 'removeAllListeners'
  | 'init'
  | 'call'
  | 'setDeviceConnectProtocol'
  | 'dispose'
  | 'uiResponse'
  | 'cancel'
  | 'updateSettings'
  | 'switchTransport'
> => ({
  getFirmwareUpdateCapabilities,
  registerFirmwareUpdateHostBinding,
  unregisterFirmwareUpdateHostBinding,
  getFirmwareUpdateHostBindingGeneration,
  prepareFirmwareUpdatePlan,
  validateFirmwareUpdatePreparedPlan,
  getLogs: () => call({ method: 'getLogs' }),
  clearSessionCache: params => call({ ...params, method: 'clearSessionCache' }),
  /**
   * 搜索设备
   */
  searchDevices: params => call({ ...params, method: 'searchDevices' }),
  detectDeviceConnectProtocol: connectId =>
    call({
      connectId,
      method: 'detectDeviceConnectProtocol',
      forceProtocolDetection: true,
    }),

  /**
   * 获取设备信息
   */
  getFeatures: (connectId, params) => call({ ...params, connectId, method: 'getFeatures' }),
  getDeviceState: (connectId, params) => {
    const { refresh: _refresh, includeRaw: _includeRaw, ...commonParams } = (params ?? {}) as any;
    return call({ ...commonParams, connectId, method: 'getDeviceState' });
  },
  getOnekeyFeatures: (connectId, params) =>
    call({ ...params, connectId, method: 'getOnekeyFeatures' }),

  /**
   * 检查固件版本
   */
  checkFirmwareRelease: connectId => call({ connectId, method: 'checkFirmwareRelease' }),

  /**
   * 检查蓝牙固件版本
   */
  checkBLEFirmwareRelease: connectId => call({ connectId, method: 'checkBLEFirmwareRelease' }),

  /**
   * 检查 Bridge 是否安装
   */
  checkBridgeStatus: () => call({ method: 'checkBridgeStatus' }),

  checkBridgeRelease: (connectId, params) =>
    call({ ...params, connectId, method: 'checkBridgeRelease' }),

  checkBootloaderRelease: (connectId, params) =>
    call({ ...params, connectId, method: 'checkBootloaderRelease' }),

  checkAllFirmwareRelease: (connectId, params) =>
    call({ ...params, connectId, method: 'checkAllFirmwareRelease' }),
  checkFirmwareTypeAvailable: params => call({ ...params, method: 'checkFirmwareTypeAvailable' }),

  cipherKeyValue: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cipherKeyValue' }),

  testInitializeDeviceDuration: (connectId, params) =>
    call({ ...params, connectId, method: 'testInitializeDeviceDuration' }),
  testProtocolV2Ping: (connectId, params) =>
    call({ ...params, connectId, method: 'testProtocolV2Ping' }),
  preInitialize: (connectId, params) => call({ ...params, connectId, method: 'preInitialize' }),
  deviceBackup: connectId => call({ connectId, method: 'deviceBackup' }),
  deviceChangePin: (connectId, params) => call({ ...params, connectId, method: 'deviceChangePin' }),
  deviceFlags: (connectId, params) => call({ ...params, connectId, method: 'deviceFlags' }),
  deviceRebootToBoardloader: connectId => call({ connectId, method: 'deviceRebootToBoardloader' }),
  deviceRebootToBootloader: connectId => call({ connectId, method: 'deviceRebootToBootloader' }),

  // Pro2 business API
  deviceReboot: (connectId, params) => call({ ...params, connectId, method: 'deviceReboot' }),
  deviceGetOnboardingStatus: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceGetOnboardingStatus' }),
  deviceUploadWallpaper: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceUploadWallpaper' }),
  deviceGetTheme: (connectId, params) => call({ ...params, connectId, method: 'deviceGetTheme' }),
  deviceUploadTheme: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceUploadTheme' }),
  deviceResetTheme: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceResetTheme' }),
  deviceUploadNft: (connectId, params) => call({ ...params, connectId, method: 'deviceUploadNft' }),
  uploadPortfolio: (connectId, params) => call({ ...params, connectId, method: 'uploadPortfolio' }),
  deviceTotpGetStatus: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceTotpGetStatus' }),
  deviceTotpImport: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceTotpImport' }),
  deviceTotpExport: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceTotpExport' }),
  deviceTimeSync: (connectId, params) => call({ ...params, connectId, method: 'deviceTimeSync' }),
  deviceTimeGet: (connectId, params) => call({ ...params, connectId, method: 'deviceTimeGet' }),
  deviceRecovery: (connectId, params) => call({ ...params, connectId, method: 'deviceRecovery' }),
  deviceReset: (connectId, params) => call({ ...params, connectId, method: 'deviceReset' }),
  deviceSettings: (connectId, params) => call({ ...params, connectId, method: 'deviceSettings' }),
  deviceUpdateReboot: connectId => call({ connectId, method: 'deviceUpdateReboot' }),
  deviceUploadResource: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceUploadResource' }),
  deviceSupportFeatures: connectId => call({ connectId, method: 'deviceSupportFeatures' }),
  deviceVerify: (connectId, params) => call({ ...params, connectId, method: 'deviceVerify' }),
  deviceWipe: connectId => call({ connectId, method: 'deviceWipe' }),
  deviceFullyUploadResource: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceFullyUploadResource' }),
  deviceUpdateBootloader: (connectId, params) =>
    call({ ...params, connectId, method: 'deviceUpdateBootloader' }),
  getPassphraseState: (connectId, params) =>
    call({ ...params, connectId, method: 'getPassphraseState' }),
  openWalletSession: (connectId, params) =>
    call({ ...params, connectId, method: 'openWalletSession' }),
  deviceCancel: (connectId, params) => call({ ...params, connectId, method: 'deviceCancel' }),
  deviceLock: (connectId, params) => call({ ...params, connectId, method: 'deviceLock' }),
  deviceUnlock: (connectId, params) =>
    call({ ...params, useEmptyPassphrase: true, connectId, method: 'deviceUnlock' }),

  getNextU2FCounter: (connectId, params) =>
    call({ ...params, connectId, method: 'getNextU2FCounter' }),
  setU2FCounter: (connectId, params) => call({ ...params, connectId, method: 'setU2FCounter' }),

  allNetworkGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'allNetworkGetAddress' }),
  allNetworkGetAddressByLoop: (connectId, deviceId, params) => {
    const { onLoopItemResponse, onAllItemsResponse, ...restParams } = params;

    const callbackId = generateCallbackId();
    registerCallback(callbackId, onLoopItemResponse);

    const callbackIdFinish = generateCallbackId();
    registerCallback(callbackIdFinish, (data?: AllNetworkAddress[], error?: Unsuccessful) => {
      onAllItemsResponse?.(data, error);
      cleanupCallback(callbackIdFinish);
      cleanupCallback(callbackId);
    });

    return call({
      ...restParams,
      connectId,
      deviceId,
      method: 'allNetworkGetAddressByLoop',
      callbackId,
      callbackIdFinish,
    });
  },

  evmGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmGetAddress' }),
  evmGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmGetPublicKey' }),
  evmSignPQPayment: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmSignPQPayment' }),
  evmSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmSignMessage' }),
  evmSignMessageEIP712: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmSignMessageEIP712' }),
  evmSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmSignTransaction' }),
  evmSignTypedData: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmSignTypedData' }),
  evmVerifyMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'evmVerifyMessage' }),

  btcGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcGetAddress' }),
  btcGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcGetPublicKey' }),
  btcDeriveContextHash: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcDeriveContextHash' }),
  btcSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcSignMessage' }),
  btcSignPsbt: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcSignPsbt' }),
  btcSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcSignTransaction' }),
  btcVerifyMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'btcVerifyMessage' }),

  starcoinGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starcoinGetAddress' }),
  starcoinGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starcoinGetPublicKey' }),
  starcoinSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starcoinSignMessage' }),
  starcoinSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starcoinSignTransaction' }),
  starcoinVerifyMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starcoinVerifyMessage' }),

  nemGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nemGetAddress' }),
  nemSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nemSignTransaction' }),

  solGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'solGetAddress' }),
  solSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'solSignTransaction' }),
  solSignOffchainMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'solSignOffchainMessage' }),
  solSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'solSignMessage' }),

  stellarGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'stellarGetAddress' }),
  stellarSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'stellarSignTransaction' }),

  firmwareUpdate: (connectId, params) => call({ ...params, connectId, method: 'firmwareUpdate' }),
  firmwareUpdateV2: (connectId, params) =>
    call({ ...params, connectId, method: 'firmwareUpdateV2' }),
  firmwareUpdateV3: (connectId, params) =>
    call({ ...params, connectId, method: 'firmwareUpdateV3' }),
  firmwareUpdateV4: (connectId, params) =>
    call({ ...params, connectId, method: 'firmwareUpdateV4' }),
  promptWebDeviceAccess: params => call({ ...params, method: 'promptWebDeviceAccess' }),

  tronGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tronGetAddress' }),
  tronSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tronSignMessage' }),
  tronSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tronSignTransaction' }),

  confluxGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'confluxGetAddress' }),
  confluxSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'confluxSignMessage' }),
  confluxSignMessageCIP23: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'confluxSignMessageCIP23' }),
  confluxSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'confluxSignTransaction' }),

  nearGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nearGetAddress' }),
  nearSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nearSignTransaction' }),

  aptosGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'aptosGetAddress' }),
  aptosGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'aptosGetPublicKey' }),
  aptosSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'aptosSignMessage' }),
  aptosSignInMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'aptosSignInMessage' }),
  aptosSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'aptosSignTransaction' }),

  algoGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'algoGetAddress' }),
  algoSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'algoSignTransaction' }),

  cosmosGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cosmosGetAddress' }),
  cosmosGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cosmosGetPublicKey' }),
  cosmosSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cosmosSignTransaction' }),

  xrpGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'xrpGetAddress' }),
  xrpSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'xrpSignTransaction' }),

  suiGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'suiGetAddress' }),
  suiGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'suiGetPublicKey' }),
  suiSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'suiSignMessage' }),
  suiSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'suiSignTransaction' }),

  cardanoGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cardanoGetAddress' }),
  cardanoGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cardanoGetPublicKey' }),
  cardanoSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cardanoSignTransaction' }),
  cardanoSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'cardanoSignMessage' }),

  filecoinGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'filecoinGetAddress' }),
  filecoinSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'filecoinSignTransaction' }),

  polkadotGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'polkadotGetAddress' }),
  polkadotSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'polkadotSignTransaction' }),

  kaspaGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'kaspaGetAddress' }),
  kaspaSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'kaspaSignTransaction' }),
  nexaGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nexaGetAddress' }),
  nexaSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nexaSignTransaction' }),

  nostrGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nostrGetPublicKey' }),
  nostrSignEvent: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nostrSignEvent' }),
  nostrEncryptMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nostrEncryptMessage' }),
  nostrDecryptMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nostrDecryptMessage' }),
  nostrSignSchnorr: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nostrSignSchnorr' }),
  lnurlAuth: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'lnurlAuth' }),

  nervosGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nervosGetAddress' }),
  nervosSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'nervosSignTransaction' }),

  dnxGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'dnxGetAddress' }),
  dnxSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'dnxSignTransaction' }),

  tonGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tonGetAddress' }),
  tonSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tonSignMessage' }),
  tonSignProof: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tonSignProof' }),
  tonSignData: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'tonSignData' }),

  scdoGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'scdoGetAddress' }),
  scdoSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'scdoSignMessage' }),
  scdoSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'scdoSignTransaction' }),

  alephiumGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'alephiumGetAddress' }),
  alephiumSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'alephiumSignMessage' }),
  alephiumSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'alephiumSignTransaction' }),

  benfenGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'benfenGetAddress' }),
  benfenGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'benfenGetPublicKey' }),
  benfenSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'benfenSignTransaction' }),
  benfenSignMessage: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'benfenSignMessage' }),

  neoGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'neoGetAddress' }),
  neoSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'neoSignTransaction' }),
  zcashGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'zcashGetAddress' }),
  zcashGetFullViewingKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'zcashGetFullViewingKey' }),
  zcashSignPczt: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'zcashSignPczt' }),

  moneroGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'moneroGetAddress' }),
  moneroGetWatchKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'moneroGetWatchKey' }),
  moneroKeyImageSync: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'moneroKeyImageSync' }),
  moneroSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'moneroSignTransaction' }),
  starknetGetPublicKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starknetGetPublicKey' }),
  starknetGetAddress: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starknetGetAddress' }),
  starknetSignTransaction: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starknetSignTransaction' }),
  starknetExportPrivacyViewingKey: (connectId, deviceId, params) =>
    call({ ...params, connectId, deviceId, method: 'starknetExportPrivacyViewingKey' }),
});
