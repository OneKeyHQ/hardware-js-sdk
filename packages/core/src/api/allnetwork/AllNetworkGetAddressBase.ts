import semver from 'semver';
import {
  EDeviceType,
  ERRORS,
  HardwareError,
  HardwareErrorCode,
  HardwareErrorCodeMessage,
} from '@onekeyfe/hd-shared';

import { serializedPath, toHardened } from '../helpers/pathUtils';
import { BaseMethod } from '../BaseMethod';
import { invalidParameter, validateParams } from '../helpers/paramsValidator';
import { PROTO } from '../../constants';
import { findMethod } from '../utils';
import { DEVICE, IFRAME, createUiMessage } from '../../events';
import { UI_REQUEST } from '../../constants/ui-request';
import { onDeviceButtonHandler } from '../../core';
import { runMethodWithUnlockPolicy } from '../../protocols/protocol-v2/unlockPolicyRunner';
import { supportsProtocolV2Message } from '../../protocols/protocol-v2/features';
import {
  completeRequestContext,
  createRequestContext,
  updateRequestContext,
} from '../../utils/tracing';

import type { Device, DeviceEvents } from '../../device/Device';
import type { DeviceCommands } from '../../device/DeviceCommands';
import type { CoreApi } from '../../types';
import type {
  AllNetworkAddress,
  AllNetworkAddressParams,
  CommonResponseParams,
  INetwork,
} from '../../types/api/allNetworkGetAddress';

const Mainnet = 'mainnet';

const MoneroNetworkTypes = new Map<string, number>([
  [Mainnet, PROTO.MoneroNetworkType.MAINNET],
  ['testnet', PROTO.MoneroNetworkType.TESTNET],
  ['stagenet', PROTO.MoneroNetworkType.STAGENET],
]);

export type NetworkConfig = {
  methodName: keyof CoreApi;
  getParams?: (baseParams: AllNetworkAddressParams, chainName?: string, methodName?: string) => any;
  dependOnMethodName?: (keyof CoreApi)[];
};

export type INetworkReal = Exclude<INetwork, 'tbtc' | 'bch' | 'doge' | 'ltc' | 'neurai'>;

export type NetworkConfigMap = {
  [K in INetworkReal]: NetworkConfig;
};

export const networkAliases: {
  [key: string]: { name: INetworkReal; coin: string };
} = {
  tbtc: { name: 'btc', coin: 'Testnet' },
  bch: { name: 'btc', coin: 'Bcash' },
  doge: { name: 'btc', coin: 'Dogecoin' },
  ltc: { name: 'btc', coin: 'Litecoin' },
  neurai: { name: 'btc', coin: 'Neurai' },
};

const networkConfigMap: NetworkConfigMap = {
  btc: {
    methodName: 'btcGetPublicKey',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => ({
      coin: chainName,
      ...baseParams,
    }),
  },
  evm: {
    methodName: 'evmGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;
      let chainId;
      if (chainName) {
        chainId = parseInt(chainName);
      }
      return {
        chainId,
        path,
        showOnOneKey,
      };
    },
  },
  sol: {
    methodName: 'solGetAddress',
  },
  algo: {
    methodName: 'algoGetAddress',
  },
  near: {
    methodName: 'nearGetAddress',
  },
  stc: {
    methodName: 'starcoinGetAddress',
  },
  cfx: {
    methodName: 'confluxGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;
      return {
        chainId: parseInt(chainName ?? '1029'),
        path,
        showOnOneKey,
      };
    },
  },
  tron: {
    methodName: 'tronGetAddress',
  },
  aptos: {
    methodName: 'aptosGetAddress',
  },
  xrp: {
    methodName: 'xrpGetAddress',
  },
  cosmos: {
    methodName: 'cosmosGetPublicKey',
    getParams: (baseParams: AllNetworkAddressParams) => {
      const { path, prefix, showOnOneKey } = baseParams;
      return {
        hrp: prefix,
        path,
        showOnOneKey,
      };
    },
  },
  ada: {
    methodName: 'cardanoGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;

      const addressPath =
        typeof path === 'string' ? `${path}/0/0` : serializedPath([...path, 0, 0]);
      const stakingPath =
        typeof path === 'string' ? `${path}/2/0` : serializedPath([...path, 2, 0]);

      let networkId = 1;
      if (chainName) {
        networkId = chainName === Mainnet ? 1 : 0;
      }

      return {
        addressParameters: {
          addressType: PROTO.CardanoAddressType.BASE,
          path: addressPath,
          stakingPath,
        },
        protocolMagic: 764824073,
        networkId,
        derivationType: PROTO.CardanoDerivationType.ICARUS,
        showOnOneKey,
        address: '',
        isCheck: false,
      };
    },
  },
  sui: {
    methodName: 'suiGetAddress',
  },
  benfen: {
    methodName: 'benfenGetAddress',
  },
  fil: {
    methodName: 'filecoinGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;
      let isTestnet = false;
      if (chainName) {
        isTestnet = chainName !== Mainnet;
      }
      return {
        isTestnet,
        path,
        showOnOneKey,
      };
    },
  },
  dot: {
    methodName: 'polkadotGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, prefix, showOnOneKey } = baseParams;
      if (!prefix || !chainName) {
        throw new Error('Invalid params');
      }
      return {
        prefix: parseInt(prefix),
        network: chainName,
        path,
        showOnOneKey,
      };
    },
  },
  kaspa: {
    methodName: 'kaspaGetAddress',
    getParams: (baseParams: AllNetworkAddressParams) => {
      const { path, prefix, showOnOneKey, useTweak } = baseParams;
      return {
        scheme: 'schnorr',
        prefix,
        path,
        showOnOneKey,
        useTweak,
      };
    },
  },
  nexa: {
    methodName: 'nexaGetAddress',
    getParams: (baseParams: AllNetworkAddressParams) => {
      const { path, prefix, showOnOneKey } = baseParams;
      return {
        scheme: 'Schnorr',
        prefix,
        path,
        showOnOneKey,
      };
    },
  },
  dynex: {
    methodName: 'dnxGetAddress',
  },
  nervos: {
    methodName: 'nervosGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;
      return {
        network: chainName,
        path,
        showOnOneKey,
      };
    },
  },
  scdo: {
    methodName: 'scdoGetAddress',
  },
  ton: {
    methodName: 'tonGetAddress',
  },
  alph: {
    methodName: 'alephiumGetAddress',
  },
  nostr: {
    methodName: 'nostrGetPublicKey',
  },
  neo: {
    methodName: 'neoGetAddress',
  },
  stellar: {
    methodName: 'stellarGetAddress',
  },
  xmr: {
    methodName: 'moneroGetAddress',
    getParams: (baseParams: AllNetworkAddressParams, chainName?: string) => {
      const { path, showOnOneKey } = baseParams;
      const networkType = MoneroNetworkTypes.get(chainName ?? Mainnet);
      if (networkType === undefined) {
        throw invalidParameter(`Unsupported Monero chainName: ${chainName}`);
      }
      return {
        path,
        networkType,
        showOnOneKey,
      };
    },
  },
  zcash: {
    methodName: 'zcashGetAddress',
    // The account's unified address and seed fingerprint; the viewing key needs its own confirmed export.
    getParams: (baseParams: AllNetworkAddressParams) => {
      const { path, showOnOneKey } = baseParams;
      return {
        path,
        showOnOneKey,
        addressType: PROTO.ZcashAddressType.UNIFIED_ORCHARD,
        scope: PROTO.ZcashAddressScope.EXTERNAL,
        diversifierIndex: 0,
        includeSeedFingerprint: true,
      };
    },
  },
  starknet: {
    methodName: 'starknetGetPublicKey',
    getParams: (baseParams: AllNetworkAddressParams) => {
      const { path, showOnOneKey } = baseParams;
      return {
        path,
        publicKeyType: PROTO.StarknetPublicKeyType.STARK,
        showOnOneKey: showOnOneKey ?? false,
      };
    },
  },
};

type MethodParams = {
  methodName: keyof CoreApi;
  params: Parameters<CoreApi[keyof CoreApi]>[0];
  _originRequestParams: AllNetworkAddressParams;
  _originalIndex: number;
};

export default abstract class AllNetworkGetAddressBase extends BaseMethod<
  {
    address_n: number[];
    show_display: boolean;
    network: string;
    chain_name?: string;
  }[]
> {
  getSupportedProtocols() {
    return ['V1', 'V2'] as const;
  }

  abortController: AbortController | null = null;

  protected loadingCleanupInBackground = false;

  private loadingCommands?: DeviceCommands;

  // DeviceSessionGet selects the SE wallet like Initialize(session_id). Nested
  // all-network methods skip callAPI, so the first chain call still resumes;
  // later same-domain calls reuse that session. Cardano may Ask [Standard,
  // Cardano] once, which also covers later non-Cardano commands.
  private protocolV2ResumedSeedDomains = new Set<'standard' | 'cardano'>();

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];

    // check payload
    validateParams(this.payload, [{ name: 'bundle', type: 'array' }]);

    // check bundle
    this.payload?.bundle?.forEach((batch: AllNetworkAddressParams) => {
      validateParams(batch, [
        { name: 'path', required: true },
        { name: 'network', type: 'string', required: true },
        { name: 'chainName', type: 'string' },
        { name: 'showOnOneKey', type: 'boolean' },
      ]);
    });
  }

  generateMethodName({
    network,
    payload,
    originalIndex,
  }: {
    network: INetwork;
    payload: AllNetworkAddressParams;
    originalIndex: number;
  }): MethodParams {
    const { name: networkName, coin } = networkAliases[network] || {
      name: network,
      coin: payload?.chainName,
    };
    const config = networkConfigMap[networkName];
    if (!config) {
      throw new Error(`Unsupported network: ${network}`);
    }

    return {
      methodName: config.methodName,
      params: {
        ...(config?.getParams?.(payload, coin, config.methodName) ?? payload),
        originPayload: payload,
      },
      _originRequestParams: payload,
      _originalIndex: originalIndex,
    };
  }

  private hasProtocolV2WalletResume(deriveCardano?: boolean) {
    if (deriveCardano) {
      return this.protocolV2ResumedSeedDomains.has('cardano');
    }
    return (
      this.protocolV2ResumedSeedDomains.has('standard') ||
      this.protocolV2ResumedSeedDomains.has('cardano')
    );
  }

  private markProtocolV2WalletResumed(deriveCardano?: boolean) {
    this.protocolV2ResumedSeedDomains.add('standard');
    if (deriveCardano) {
      this.protocolV2ResumedSeedDomains.add('cardano');
    }
  }

  async callMethod(
    methodName: keyof CoreApi,
    params: any & {
      bundle: (any & { _originRequestParams: CommonResponseParams })[];
    },
    rootFingerprint: number,
    postMessage = this.postMessage
  ) {
    const method: BaseMethod = findMethod({
      event: IFRAME.CALL,
      type: IFRAME.CALL,
      payload: {
        connectId: this.payload.connectId,
        deviceId: this.payload.deviceId,
        method: methodName,
        ...params,
      },
    });

    method.connector = this.connector;
    method.postMessage = postMessage;
    if (this.context) {
      method.setContext?.(this.context);
    }

    method.requestContext = createRequestContext(method.responseID, methodName, {
      sdkInstanceId: this.sdkInstanceId,
      connectId: this.payload.connectId,
      parentResponseID: this.responseID,
    });

    const onSignalAbort = () => {
      this.abortController?.abort(HardwareErrorCodeMessage[HardwareErrorCode.RepeatUnlocking]);
    };

    const buttonListener = (...[device, request]: [...DeviceEvents['button']]) => {
      if (request.code === 'ButtonRequest_PinEntry' || request.code === 'ButtonRequest_AttachPin') {
        onSignalAbort();
      } else {
        onDeviceButtonHandler(device, request);
      }
    };

    let result: AllNetworkAddress[];
    let requestError: Error | undefined;
    try {
      method.init();
      method.setDevice?.(this.device);
      method.context = this.context;

      if (method.requestContext && this.device) {
        updateRequestContext(method.requestContext.responseID, {
          deviceInstanceId: this.device.instanceId,
          commandsInstanceId: this.device.commands?.instanceId,
        });
      }

      // pro pin event
      this.device.on(DEVICE.BUTTON, buttonListener);
      // classic pin event
      this.device.on(DEVICE.PIN, onSignalAbort);
      this.device.on(DEVICE.PASSPHRASE, onSignalAbort);

      preCheckDeviceSupport(this.device, method);
      const response = await runMethodWithUnlockPolicy<any[]>(method, this.device, {
        context: this.protocolV2UnlockContext,
        prepare: async () => {
          if (this.temporarySafetyCheckPrompted) {
            method.temporarySafetyCheckPrompted = true;
          } else {
            const appliedTemporarySafetyCheck = await method.checkSafetyLevelOnTestNet();
            if (appliedTemporarySafetyCheck) {
              this.temporarySafetyCheckPrompted = true;
            }
          }

          // Nested chain methods skip callAPI's session gate. Resume the requested
          // wallet once per seed domain; DeviceSessionGet is sticky like V1
          // Initialize, so later addresses and chains reuse it.
          const useEmptyPassphrase = this.payload.useEmptyPassphrase === true;
          const deriveCardano = method.name.startsWith('cardano') ? true : undefined;
          const shouldResumeWalletSession = useEmptyPassphrase || !!this.payload.passphraseState;
          if (
            this.device.isProtocolV2() &&
            shouldResumeWalletSession &&
            !this.hasProtocolV2WalletResume(deriveCardano)
          ) {
            const passphraseStateSafety = await this.device.checkPassphraseStateSafety(
              this.payload.passphraseState,
              useEmptyPassphrase,
              this.payload.skipPassphraseCheck,
              deriveCardano,
              this.protocolV2UnlockContext?.preflightMainPinSelected
            );
            if (!passphraseStateSafety) {
              throw ERRORS.TypedError(HardwareErrorCode.DeviceCheckPassphraseStateError);
            }
            this.markProtocolV2WalletResumed(deriveCardano);
          }
        },
      });

      if (!Array.isArray(response) || response.length === 0) {
        throw new Error('No response');
      }

      result = response.map((item, index) => ({
        ...params.bundle[index]._originRequestParams,
        success: true,
        payload: {
          ...item,
          rootFingerprint,
        },
      }));
    } catch (e: any) {
      requestError = e instanceof Error ? e : new Error(String(e));
      const error = handleSkippableHardwareError(e, this.device, method);

      if (error) {
        result = params.bundle.map((item: { _originRequestParams: any }) => ({
          ...item._originRequestParams,
          success: false,
          payload: {
            error: error.message,
            code: error.errorCode,
            params: error.params,
            connectId: method.connectId,
            deviceId: method.deviceId,
          },
        }));
      } else {
        throw e;
      }
    } finally {
      if (method.requestContext) {
        completeRequestContext(method.requestContext.responseID, requestError);
      }
      this.device.off(DEVICE.BUTTON, buttonListener);
      this.device.off(DEVICE.PIN, onSignalAbort);
      this.device.off(DEVICE.PASSPHRASE, onSignalAbort);
    }

    return result;
  }

  abstract getAllNetworkAddress(rootFingerprint: number): Promise<AllNetworkAddress[]>;

  protected async stopAllNetworkLoading(canSend = true) {
    const commands = this.loadingCommands;
    this.loadingCommands = undefined;
    // Never send cleanup through a replacement or disposed connection.
    if (!canSend || !commands || commands.disposed || commands !== this.device.commands) return;
    try {
      await commands.typedCall('DeviceAnimationControl', 'Success', {
        action: PROTO.DeviceAnimationAction.AnimationAction_Stop,
      });
    } catch {
      // Cleanup must not mask the operation result. Firmware also has an idle timeout.
    }
  }

  async run() {
    this.loadingCleanupInBackground = false;
    try {
      if (
        this.device.isProtocolV2() &&
        (this.device.getCurrentDeviceType() === EDeviceType.Pro2 ||
          this.device.getCurrentDeviceType() === EDeviceType.Neo ||
          this.device.getCurrentDeviceType() === EDeviceType.Classic2)
      ) {
        const protocolInfo = await this.device.ensureProtocolV2RuntimeContext();
        if (supportsProtocolV2Message(protocolInfo, 60461)) {
          const { commands } = this.device;
          await commands.typedCall('DeviceAnimationControl', 'Success', {
            action: PROTO.DeviceAnimationAction.AnimationAction_Start,
          });
          this.loadingCommands = commands;
        }
      }

      const res = await this.device.commands.typedCall('GetPublicKey', 'PublicKey', {
        address_n: [toHardened(44), toHardened(1), toHardened(0)],
        coin_name: 'Testnet',
        script_type: 'SPENDADDRESS',
        show_display: false,
      });

      if (!this.device.isProtocolV2()) {
        this.postMessage(createUiMessage(UI_REQUEST.CLOSE_UI_PIN_WINDOW));
      }

      if (res.message.root_fingerprint == null) {
        throw ERRORS.TypedError(HardwareErrorCode.CallMethodInvalidParameter);
      }

      this.abortController = new AbortController();

      return await this.getAllNetworkAddress(res.message.root_fingerprint);
    } catch (e) {
      // A failed call may have invalidated the transport link without disposing
      // DeviceCommands. Let firmware time out instead of reconnecting for Stop.
      await this.stopAllNetworkLoading(false);
      if (e instanceof HardwareError && e.errorCode === HardwareErrorCode.RepeatUnlocking) {
        throw ERRORS.TypedError(HardwareErrorCode.RepeatUnlocking, e.message);
      }
      throw e;
    } finally {
      // The callback API returns before its chain requests finish.
      if (!this.loadingCleanupInBackground) await this.stopAllNetworkLoading();
    }
  }
}

/**
 * @experiment Check if the device supports the method
 * @param device
 * @param method BaseMethod
 */
function preCheckDeviceSupport(device: Device, method: BaseMethod) {
  method.assertProtocolSupported(device.getProtocol(), device.getCurrentFirmwareType());
  const versionRange = device.getCurrentMethodVersionRange(type => method.getVersionRange()[type]);
  const currentVersion = device.getCurrentFirmwareVersionString() ?? '0.0.0';

  if (
    versionRange &&
    semver.valid(versionRange.min) &&
    semver.lt(currentVersion, versionRange.min)
  ) {
    throw ERRORS.createNeedUpgradeFirmwareHardwareError({
      currentVersion,
      requireVersion: versionRange.min,
      methodName: method.name,
      firmwareType: device.getCurrentFirmwareType(),
    });
  } else if (method.strictCheckDeviceSupport && !versionRange) {
    throw ERRORS.createDeviceNotSupportMethodError(method.name, device.getCurrentFirmwareType());
  }
}

// Pro 2 reports a message type it lacks as `Failure_ProcessError,Handler not found: ...`.
const UNSUPPORTED_MESSAGE_FAILURES = [
  'Failure_UnexpectedMessage',
  'Failure_UnknownMessage',
  'Handler not found: No handler for type',
];

// Errors that rule out only the chain at hand, so the other chains go on.
const SKIPPABLE_ERROR_CODES: number[] = [
  HardwareErrorCode.CallMethodNeedUpgradeFirmware,
  HardwareErrorCode.DeviceNotSupportMethod,
  HardwareErrorCode.ForbiddenKeyPath,
  HardwareErrorCode.DeviceNotSupportPath,
];

export function handleSkippableHardwareError(
  e: any,
  device: Device,
  method: BaseMethod
): HardwareError | undefined {
  let error: HardwareError | undefined;

  if (e instanceof HardwareError && e.errorCode !== HardwareErrorCode.RuntimeError) {
    if (SKIPPABLE_ERROR_CODES.includes(e.errorCode)) {
      error = e;
    }
  } else if (UNSUPPORTED_MESSAGE_FAILURES.some(text => e.message?.includes(text))) {
    const versionRange = device.getCurrentMethodVersionRange(
      type => method.getVersionRange()[type]
    );
    const currentVersion = device.getCurrentFirmwareVersionString() ?? '0.0.0';

    if (
      versionRange &&
      semver.valid(versionRange.min) &&
      semver.lt(currentVersion, versionRange.min)
    ) {
      error = ERRORS.createNeedUpgradeFirmwareHardwareError({
        currentVersion,
        requireVersion: versionRange.min,
        methodName: method.name,
        firmwareType: device.getCurrentFirmwareType(),
      });
    } else {
      error = ERRORS.createDeviceNotSupportMethodError(
        method.name,
        device.getCurrentFirmwareType()
      );
    }
  }

  return error;
}
