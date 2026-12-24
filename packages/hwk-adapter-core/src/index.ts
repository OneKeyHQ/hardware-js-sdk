export {
  HardwareErrorCode,
  ORPHAN_ELIGIBLE_ERROR_CODES,
  createHwkError,
  defaultOriginForCode,
  defaultRecoveryForCode,
  isHardwareErrorCode,
  isHwkRecoveryHint,
  operationMayHaveCompletedParams,
} from './types/errors';
export type {
  HwkError,
  HwkErrorOrigin,
  HwkRecoveryHint,
  HwkRecoveryScope,
  IHwkErrorPayload,
  IOperationMayHaveCompletedParams,
} from './types/errors';

export type { Success, Failure, Response } from './types/response';
export { success, failure } from './types/response';

export type {
  VendorType,
  ConnectionType,
  TransportType,
  DeviceInfo,
  DeviceTarget,
  DeviceCapabilities,
  DeviceSearchTarget,
  SearchTargetReusePolicy,
  WalletIdentity,
} from './types/device';
export { resolveSearchTargetReusePolicy, toPhysicalDeviceSearchTarget } from './types/device';

export type {
  EvmGetAddressParams,
  EvmAddress,
  EvmSignTxParams,
  EvmSignTxLedgerParams,
  EvmSignTxTrezorParams,
  EvmEthereumDefinitions,
  EvmPaymentRequest,
  EvmPaymentRequestMemo,
  EvmSignedTx,
  EvmSignMsgParams,
  EvmSignTypedDataParams,
  EvmSignTypedDataFull,
  EvmSignTypedDataHash,
  EIP712Domain,
  EvmSignature,
  IEvmMethods,
} from './types/chain-evm';

export type {
  BtcGetAddressParams,
  BtcAddress,
  BtcGetPublicKeyParams,
  BtcPublicKey,
  BtcSignTxParams,
  BtcTxInput,
  BtcTxOutput,
  BtcPaymentRequest,
  BtcPaymentRequestMemo,
  BtcRefTransaction,
  BtcSignedTx,
  BtcSignPsbtParams,
  BtcSignedPsbt,
  BtcSignMsgParams,
  BtcSignature,
  IBtcMethods,
} from './types/chain-btc';

export type {
  SolGetAddressParams,
  SolAddress,
  SolSignTxParams,
  SolSignedTx,
  SolSignMsgParams,
  SolOffchainMessageV1Params,
  SolSignature,
  ISolMethods,
} from './types/chain-sol';

export type {
  TronGetAddressParams,
  TronAddress,
  TronResource,
  TronTransferContract,
  TronTriggerSmartContract,
  TronFreezeBalanceV2Contract,
  TronUnfreezeBalanceV2Contract,
  TronVote,
  TronVoteWitnessContract,
  TronWithdrawExpireUnfreezeContract,
  TronContract,
  TronSignTxParams,
  TronSignedTx,
  TronSignMsgParams,
  TronSignature,
  ITronMethods,
} from './types/chain-tron';

export type {
  ZcashFullViewingKeyMode,
  ZcashGetFullViewingKeyParams,
  ZcashFullViewingKey,
  ZcashGetShieldedAddressParams,
  ZcashShieldedAddress,
} from './types/chain-zcash';

export type { PassphraseStateAware } from './types/passphrase';

export type { ExportedAccountKey, QrDisplayData, QrResponseData } from './types/qr';

export type { ChainForFingerprint } from './types/fingerprint';
export {
  CHAIN_FINGERPRINT_PATHS,
  deriveDeviceFingerprint,
  parseBip32MasterFingerprint,
  parseWalletMasterFingerprint,
  MISSING_BIP32_MASTER_FINGERPRINT,
} from './types/fingerprint';

export type {
  IHardwareWallet,
  CancelCapability,
  IDeviceManagerMethods,
  IGetFeaturesOptions,
  IWalletStateMethods,
  SearchDevicesOptions,
  PassphraseResponse,
  ChainCapability,
  TrezorBrightnessParams,
  TrezorChangePinParams,
  TrezorDeviceSettingsParams,
  TrezorDisplayRotation,
  TrezorSafetyCheckLevel,
  ICommonCallParams,
  IHardwareConnectionContext,
  HardwareConnectionTransport,
  HardwareTransportPolicy,
  KnownDeviceConnection,
  HardwareCallExtra,
  DeviceSelectionContext,
  DeviceSelectionRequest,
  SaveDeviceBindingRequest,
  BindBleDeviceParams,
  DeviceBindingStatus,
  IDeviceManagerOperationContext,
  IPassphraseCallParams,
  IHardwareCommonCallParams,
  IHardwareCallParams,
  NullableCallArg,
  AllNetworkAddressParams,
  AllNetworkGetAddressParams,
  AllNetworkAddressResponsePayload,
  AllNetworkAddressResponse,
  AllNetworkDeviceIdentity,
  DeviceEvent,
  UiRequestEvent,
  SdkEvent,
  HardwareEvent,
  HardwareUiEvent,
  HardwareEventMap,
  DeviceEventListener,
  DeviceAuthenticityParams,
  DeviceAuthenticityResult,
} from './types/wallet';

export { DEVICE_EVENT, DEVICE } from './events/device';
export { UI_EVENT, UI_REQUEST, UI_RESPONSE } from './events/ui-request';
export type {
  DevicePermissionDeniedReason,
  DevicePermissionResponse,
  QrFallbackReason,
  SaveDeviceBindingDeclineReason,
  UiRequestOperationAttribution,
  UiResponseEvent,
} from './events/ui-request';
export { SDK } from './events/sdk';

export type {
  DeviceDescriptor,
  DeviceConnectEvent,
  DeviceDisconnectEvent,
  DeviceChangeEvent,
} from './types/transport';

export { DeviceJobQueue, abortWithReason } from './utils/DeviceJobQueue';
export type { JobOptions, ActiveJobInfo, CancelScopeHandle } from './utils/DeviceJobQueue';
export { OperationRegistry, OPERATION_DEFAULT_TTL_MS } from './utils/OperationRegistry';
export type { HardwareOperation, OperationEndReason } from './utils/OperationRegistry';
export {
  HARDWARE_RUNTIME_ID_PREFIX,
  createHardwareLinkId,
  createHardwareOperationId,
  createHardwareSearchTargetId,
  hasHardwareRuntimeIdPrefix,
  isHardwareOperationId,
  parseHardwareRuntimeId,
} from './utils/hardwareRuntimeId';
export type { HardwareRuntimeId, HardwareRuntimeIdKind } from './utils/hardwareRuntimeId';
export {
  pickConnectionContext,
  resolveHardwareOperationTarget,
} from './utils/hardwareOperationTarget';
export type { HardwareOperationTarget } from './utils/hardwareOperationTarget';

export type {
  ConnectorDevice,
  ConnectorSession,
  ConnectorConnectTarget,
  ConnectorEventType,
  ConnectorEventMap,
  ConnectorUiEvent,
  ConnectorCallResult,
  ConnectorSerializedError,
  ConnectorErrorParams,
  ConnectorConfig,
  ConnectorConnectOptions,
  ConnectorSearchDevicesOptions,
  IConnector,
  IHardwareBridge,
} from './types/connector';
export {
  assertTrezorDeviceIdentity,
  createBridgedConnector,
  createCombinedConnector,
  EConnectorInteraction,
  isTrezorDeviceIdentityMismatch,
  serializeConnectorError,
  rehydrateConnectorError,
} from './types/connector';

export { TypedEventEmitter } from './utils/TypedEventEmitter';
export type {
  ElectronBleApi,
  ElectronBleDeviceInfo,
  ElectronBleMatch,
  ElectronBleScanOptions,
  ElectronBleConnectOptions,
} from './types/electronBle';
export { rehydrateElectronBleErrors } from './types/electronBle';
export {
  emitDeviceBindingStatus,
  requestSaveDeviceBinding,
} from './utils/requestSaveDeviceBinding';
export { requestBleDeviceSelection } from './utils/requestBleDeviceSelection';
export {
  UiRequestRegistry,
  UI_REQUEST_DEFAULT_TIMEOUT_MS,
  UI_REQUEST_PREEMPTED_TAG,
  UI_REQUEST_CANCELLED_TAG,
  UI_REQUEST_TIMEOUT_TAG,
} from './utils/UiRequestRegistry';
export { compareSemver } from './utils/semver';
export { ensure0x, stripHex, padHex64, hexToBytes, bytesToHex } from './utils/hex';
export { assertBoundedCbor, boundedCborFromHex } from './utils/boundedCbor';
export { prepareSolanaOffchainMessageV1 } from './utils/solanaOffchainMessage';
export type {
  PreparedSolanaOffchainMessageV1,
  PrepareSolanaOffchainMessageV1Params,
} from './utils/solanaOffchainMessage';
export { enrichErrorMessage } from './utils/errorMessages';
export { summarizeForLog } from './utils/logSummary';
export type { LogPayloadDescriber, LogSummaryContext, LogSummaryOptions } from './utils/logSummary';
export {
  detectHardwareVendorFromDescriptor,
  isKnownNonTargetHardwareVendor,
} from './utils/deviceIdentity';
export type { DetectableHardwareVendor, HardwareDeviceIdentityInput } from './utils/deviceIdentity';
export { batchCall } from './utils/batchCall';
export {
  ALL_NETWORK_METHOD_NAMES,
  HARDWARE_METHOD_CATALOG,
  getAllNetworkMethodChain,
  getHardwareMethodMetadata,
  canReplayHardwareMethodAfterTransportFailure,
  isAllNetworkMethodName,
} from './utils/methodCatalog';
export type {
  AllNetworkMethodName,
  HardwareMethodMetadata,
  HardwareMethodName,
} from './utils/methodCatalog';
export {
  buildAllNetworkCancelledFailure,
  buildUnsupportedMethodResponse,
  isConnectionLost,
  isWalletSafetyFailure,
  isUserRefusal,
  runAllNetworkGetAddress,
} from './utils/allNetwork';
export type {
  AllNetworkAttachIdentityContext,
  AllNetworkCallItemContext,
  AllNetworkResponseContext,
  RunAllNetworkGetAddressOptions,
} from './utils/allNetwork';
export { DEVICE_CONNECT_RETRY_DELAY_MS } from './constants';
