import semver from 'semver';
import BigNumber from 'bignumber.js';
import { EDeviceType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { Enum_Capability } from '@onekeyfe/hd-transport';

import { UI_REQUEST } from '../../constants/ui-request';
import { validatePath } from '../helpers/pathUtils';
import { BaseMethod } from '../BaseMethod';
import { validateParams } from '../helpers/paramsValidator';
import { formatAnyHex, parseChainId, stripHexStartZeroes } from '../helpers/hexUtils';
import { existCapability } from '../../utils/capabilitieUtils';
import { LoggerNames, getLogger } from '../../utils/logger';
import {
  DeviceModelToTypes,
  type EthereumSignTypedDataMessage,
  type EthereumSignTypedDataTypes,
} from '../../types';
import { getEIP712Hashes } from './eip712Hash';
import { signTypedHash as signTypedHashLegacyV1 } from './legacyV1/signTypedHash';
import { shouldUseLegacyV1EvmMessages } from './protocol';
import { signTypedHash } from './latest/signTypedHash';
import { signTypedData as signTypedDataLegacyV1 } from './legacyV1/signTypedData';
import { signTypedData } from './latest/signTypedData';
import { encodeData, getFieldType, parseArrayType } from '../helpers/typeNameUtils';

import type {
  EthereumTypedDataSignature,
  EthereumTypedDataStructAck,
  EthereumTypedDataStructAckOneKey,
  MessageKey,
  MessageResponse,
  TypedCall,
} from '@onekeyfe/hd-transport';

/**
 * EthereumTypedDataStructAckOneKey and EthereumTypedDataStructAck have identical
 * fields and enum values. This zero-cost nominal conversion avoids scattered `any`.
 */
const toOneKeyStructAck = (ack: EthereumTypedDataStructAck): EthereumTypedDataStructAckOneKey =>
  ack as unknown as EthereumTypedDataStructAckOneKey;

export type EVMSignTypedDataParams = {
  addressN: number[];
  metamaskV4Compat: boolean;
  data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
  domainHash?: string;
  messageHash?: string;
  chainId?: number;
};

const MINI_MAX_STRUCT_FIELDS = 16;
const MINI_MAX_ACCESS_PATH_DEPTH = 6;
const MINI_MAX_CUSTOM_DEP_STRUCTS = 8;
const MINI_MAX_NAME_LENGTH = 63;
const MINI_MAX_DYNAMIC_VALUE_BYTES = 1536;
const MINI_MAX_ARRAY_TYPE_FIELDS = 24;
const MINI_MAX_ARRAY_ELEMENTS = 24;
const PRO_MAX_DYNAMIC_VALUE_BYTES = 1536;

const Log = getLogger(LoggerNames.Method);

// OneKey Pro firmware rejects a typed-data value above MAX_VALUE_BYTE_SIZE with
// wire.DataError("Invalid length, bigger than 1536"), surfaced by Core as
// "Failure_DataError,Invalid length, bigger than 1536". The memory patterns are
// defensive: some Pro firmware builds fail before reaching the size validation.
const PRO_TYPED_DATA_OVERFLOW_PATTERNS = [
  /Invalid length, bigger than \d+/i,
  /\b(?:not enough memory|out of memory|memory\s*error)\b/i,
  /\b(?:memory allocation|alloc(?:ation)?)\s+failed\b/i,
  /\bfailed to allocate\b/i,
];

const isProTypedDataOverflowError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return PRO_TYPED_DATA_OVERFLOW_PATTERNS.some(pattern => pattern.test(message));
};

export default class EVMSignTypedData extends BaseMethod<EVMSignTypedDataParams> {
  getSupportedProtocols() {
    return ['V1', 'V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.allowUsePreInitialize = true;

    validateParams(this.payload, [
      { name: 'path', required: true },
      { name: 'metamaskV4Compat', type: 'boolean' },
      { name: 'data', type: 'object' },
      { name: 'domainHash', type: 'hexString' },
      { name: 'messageHash', type: 'hexString' },
      { name: 'chainId', type: 'number' },
      { name: 'usePreInitialize', type: 'boolean' },
    ]);

    const { path, data, metamaskV4Compat, domainHash, messageHash, chainId } = this.payload;

    const addressN = validatePath(path, 3);

    this.params = {
      addressN,
      metamaskV4Compat,
      data,
      chainId,
    };

    if (domainHash) {
      this.params.domainHash = formatAnyHex(domainHash);
      if (messageHash) {
        this.params.messageHash = formatAnyHex(messageHash);
      } else if (!!data && (!data.primaryType || data.primaryType !== 'EIP712Domain')) {
        throw ERRORS.TypedError(
          HardwareErrorCode.CallMethodInvalidParameter,
          'message_hash should only be empty when data.primaryType=EIP712Domain'
        );
      }
    }
  }

  async handleSignTypedData({
    typedCall,
    signData,
    response,
    supportTrezor,
  }: {
    typedCall: TypedCall;
    signData: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
    response: MessageResponse<MessageKey>;
    supportTrezor: boolean;
  }) {
    const {
      types,
      primaryType,
      domain,
      message,
    }: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = signData;

    while (
      response.type === 'EthereumTypedDataStructRequest' ||
      response.type === 'EthereumTypedDataStructRequestOneKey'
    ) {
      // @ts-ignore
      const { name: typeDefinitionName } = response.message;
      const typeDefinition = types[typeDefinitionName];
      if (typeDefinition === undefined) {
        throw ERRORS.TypedError(
          'Runtime',
          `Type ${typeDefinitionName} was not defined in types object`
        );
      }

      const dataStruckAck: EthereumTypedDataStructAck = {
        members: typeDefinition.map(({ name, type: typeName }) => ({
          name,
          type: getFieldType(typeName, types),
        })),
      };

      if (supportTrezor) {
        response = await typedCall(
          'EthereumTypedDataStructAck',
          [
            'EthereumTypedDataStructRequest',
            'EthereumTypedDataValueRequest',
            'EthereumTypedDataSignature',
          ],
          dataStruckAck
        );
      } else {
        response = await typedCall(
          'EthereumTypedDataStructAckOneKey',
          [
            'EthereumTypedDataStructRequestOneKey',
            'EthereumTypedDataValueRequestOneKey',
            'EthereumTypedDataSignatureOneKey',
          ],
          toOneKeyStructAck(dataStruckAck)
        );
      }
    }

    while (
      response.type === 'EthereumTypedDataValueRequest' ||
      response.type === 'EthereumTypedDataValueRequestOneKey'
    ) {
      // @ts-ignore
      const { member_path } = response.message;

      let memberData;
      let memberTypeName: string;

      const [rootIndex, ...nestedMemberPath] = member_path;
      switch (rootIndex) {
        case 0:
          memberData = domain;
          memberTypeName = 'EIP712Domain';
          break;
        case 1:
          memberData = message;
          memberTypeName = primaryType as string;
          break;
        default:
          throw ERRORS.TypedError('Runtime', 'Root index can only be 0 or 1');
      }

      for (const index of nestedMemberPath) {
        if (Array.isArray(memberData)) {
          memberTypeName = parseArrayType(memberTypeName).entryTypeName;
          memberData = memberData[index];
        } else if (typeof memberData === 'object' && memberData !== null) {
          const memberTypeDefinition = types[memberTypeName][index];
          memberTypeName = memberTypeDefinition.type;
          memberData = (memberData as Record<string, unknown>)[memberTypeDefinition.name];
        } else {
          // TODO
        }
      }

      let encodedData;
      if (Array.isArray(memberData)) {
        // Sending the length as uint16
        encodedData = encodeData('uint16', memberData.length);
      } else {
        encodedData = encodeData(memberTypeName, memberData);
      }

      if (supportTrezor) {
        response = await typedCall(
          'EthereumTypedDataValueAck',
          // @ts-ignore
          ['EthereumTypedDataValueRequest', 'EthereumTypedDataSignature'],
          {
            value: encodedData,
          }
        );
      } else {
        response = await typedCall(
          'EthereumTypedDataValueAckOneKey',
          // @ts-ignore
          ['EthereumTypedDataValueRequestOneKey', 'EthereumTypedDataSignatureOneKey'],
          {
            value: encodedData,
          }
        );
      }
    }

    if (response.type === 'EthereumGnosisSafeTxRequest') {
      const { data } = this.params;
      const verifyingContract = data.domain?.verifyingContract;
      // verifyingContract is required by proto and essential to a Gnosis Safe signature.
      if (!verifyingContract) {
        throw ERRORS.TypedError(
          HardwareErrorCode.CallMethodInvalidParameter,
          'EIP712Domain.verifyingContract is required for Gnosis Safe transaction'
        );
      }
      const param = {
        to: data.message.to,
        value: formatAnyHex(new BigNumber(data.message.value).toString(16)),
        data: stripHexStartZeroes(formatAnyHex(data.message.data)),
        operation: parseInt(data.message.operation),
        safeTxGas: formatAnyHex(new BigNumber(data.message.safeTxGas).toString(16)),
        baseGas: formatAnyHex(new BigNumber(data.message.baseGas).toString(16)),
        gasPrice: formatAnyHex(new BigNumber(data.message.gasPrice).toString(16)),
        gasToken: data.message.gasToken,
        refundReceiver: data.message.refundReceiver,
        nonce: formatAnyHex(new BigNumber(data.message.nonce).toString(16)),
        chain_id: parseChainId(data.domain.chainId),
        verifyingContract,
      };
      response = await typedCall(
        'EthereumGnosisSafeTxAck',
        ['EthereumTypedDataSignature', 'EthereumTypedDataSignatureOneKey'],
        param
      );
    }

    if (
      response.type !== 'EthereumTypedDataSignature' &&
      response.type !== 'EthereumTypedDataSignatureOneKey'
    ) {
      throw ERRORS.TypedError('Runtime', 'Unexpected response type');
    }

    // @ts-ignore
    const { address, signature }: EthereumTypedDataSignature = response.message;
    return {
      address,
      signature,
    };
  }

  async signTypedData() {
    const { addressN, data, metamaskV4Compat, chainId } = this.params;

    let supportTrezor = false;
    let response: MessageResponse<MessageKey>;
    if (shouldUseLegacyV1EvmMessages(this.device)) {
      supportTrezor = true;
      response = await signTypedDataLegacyV1({
        typedCall: this.device.commands.typedCall.bind(this.device.commands),
        addressN,
        data,
        metamaskV4Compat,
        chainId,
      });
    } else {
      response = await signTypedData({
        typedCall: this.device.commands.typedCall.bind(this.device.commands),
        addressN,
        data,
        metamaskV4Compat,
        chainId,
      });
    }

    return this.handleSignTypedData({
      typedCall: this.device.commands.typedCall.bind(this.device.commands),
      signData: data,
      response,
      supportTrezor,
    });
  }

  signTypedHash({
    typedCall,
    addressN,
    chainId,
    domainHash,
    messageHash,
  }: {
    typedCall: TypedCall;
    addressN: number[];
    chainId: number | undefined;
    domainHash: string | undefined;
    messageHash: string | undefined;
  }) {
    if (!domainHash) throw ERRORS.TypedError('Runtime', 'domainHash is required');

    if (shouldUseLegacyV1EvmMessages(this.device)) {
      return signTypedHashLegacyV1({
        typedCall,
        addressN,
        domainHash,
        messageHash,
        chainId,
        device: this.device,
      });
    }
    return signTypedHash({
      typedCall,
      addressN,
      domainHash,
      messageHash,
      chainId,
      device: this.device,
    });
  }

  getVersionRange() {
    return {
      model_mini: {
        min: '2.1.9',
      },
    };
  }

  hasBiggerData(item: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>) {
    const data = (item.message as Record<string, unknown> | undefined)?.data as string | undefined;
    if (!data) return false;

    let biggerLimit = 1024; // 1k

    const currentVersion = this.device.getCurrentFirmwareVersionString() ?? '0.0.0';
    const currentDeviceType = this.device.getCurrentDeviceType();
    const supportBiggerDataVersion = '4.4.0';

    const supportBiggerData =
      DeviceModelToTypes.model_classic1s.includes(currentDeviceType) ||
      DeviceModelToTypes.model_pro2.includes(currentDeviceType) ||
      (DeviceModelToTypes.model_touch.includes(currentDeviceType) &&
        semver.gte(currentVersion, supportBiggerDataVersion));

    if (supportBiggerData) {
      biggerLimit = 1536; // 1.5k
    }

    const startIndex = data.startsWith('0x') ? 2 : 0;
    return (data.length - startIndex) / 2 > biggerLimit;
  }

  hasNestedArrays(item: any): boolean {
    if (!item) return false;

    if (Array.isArray(item)) {
      // item is an array
      for (const element of item) {
        if (Array.isArray(element)) {
          // element is a nested array
          return true;
        }
        if (typeof element === 'object' && element !== null) {
          // element is an object, so check its properties recursively
          if (this.hasNestedArrays(element)) {
            return true;
          }
        }
      }
    } else if (typeof item === 'object' && item !== null) {
      // item is an object, so check its properties recursively
      // eslint-disable-next-line no-restricted-syntax
      for (const property in item) {
        if (this.hasNestedArrays(item[property])) {
          return true;
        }
      }
    }
    // no nested arrays found
    return false;
  }

  hasClassicFamilyTypedDataFormatViolations(
    item: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>
  ) {
    if (!item?.types || !item.primaryType) return false;

    const isArrayType = (typeName: string) => /\[[0-9]*\]$/.test(typeName);
    const isBytesType = (typeName: string) => /^bytes(\d*)$/.test(typeName);
    const isStructType = (typeName: string) => typeName in item.types;

    if (Object.values(item.types).some(fields => fields.length > MINI_MAX_STRUCT_FIELDS)) {
      return true;
    }

    if (
      Object.entries(item.types).some(
        ([typeName, fields]) =>
          typeName.length > MINI_MAX_NAME_LENGTH ||
          fields.some(field => field.name.length > MINI_MAX_NAME_LENGTH)
      )
    ) {
      return true;
    }

    const totalArrayTypeFields = Object.values(item.types).reduce(
      (count, fields) => count + fields.filter(field => isArrayType(field.type)).length,
      0
    );
    if (totalArrayTypeFields > MINI_MAX_ARRAY_TYPE_FIELDS) {
      return true;
    }

    const getDepth = (typeName: string, visiting: Set<string>): number => {
      if (isArrayType(typeName)) {
        const { entryTypeName } = parseArrayType(typeName);
        return 1 + getDepth(entryTypeName, visiting);
      }

      if (!isStructType(typeName)) return 1;

      // Cyclic reference detected — return a value that guarantees violation
      if (visiting.has(typeName)) return MINI_MAX_ACCESS_PATH_DEPTH + 1;

      visiting.add(typeName);
      const depth = item.types[typeName].reduce((maxDepth, { type }) => {
        const nextDepth = 1 + getDepth(type, visiting);
        return Math.max(maxDepth, nextDepth);
      }, 1);
      visiting.delete(typeName);
      return depth;
    };

    const maxPathDepth =
      1 +
      Math.max(
        getDepth('EIP712Domain', new Set()),
        getDepth(item.primaryType as string, new Set())
      );
    if (maxPathDepth > MINI_MAX_ACCESS_PATH_DEPTH) {
      return true;
    }

    const depStructs = new Set<string>();
    const collectDeps = (typeName: string, visiting: Set<string>) => {
      if (isArrayType(typeName)) {
        const { entryTypeName } = parseArrayType(typeName);
        collectDeps(entryTypeName, visiting);
        return;
      }

      if (!isStructType(typeName) || visiting.has(typeName)) return;

      visiting.add(typeName);
      if (typeName !== 'EIP712Domain' && typeName !== item.primaryType) {
        depStructs.add(typeName);
      }
      item.types[typeName].forEach(({ type }) => collectDeps(type, visiting));
      visiting.delete(typeName);
    };

    collectDeps('EIP712Domain', new Set());
    collectDeps(item.primaryType as string, new Set());
    if (depStructs.size > MINI_MAX_CUSTOM_DEP_STRUCTS) {
      return true;
    }

    const dynamicSize = (typeName: string, value: unknown) => {
      if (typeName === 'string') {
        return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
      }
      if (isBytesType(typeName) && typeof value === 'string') {
        const startIndex = value.startsWith('0x') ? 2 : 0;
        return (value.length - startIndex) / 2;
      }
      return 0;
    };

    const walkValue = (typeName: string, value: unknown): boolean => {
      if (value == null) return false;

      if (isArrayType(typeName)) {
        if (!Array.isArray(value)) return false;
        const { entryTypeName } = parseArrayType(typeName);
        const entryIsStruct = isStructType(entryTypeName);
        const entryIsPrimitive = !entryIsStruct && !isArrayType(entryTypeName);

        // In MetaMask V4, struct arrays are encoded individually and each element
        // occupies a slot, so large struct arrays hit firmware limits just like primitives.
        // In non-V4 mode struct arrays are hashed as a single blob, bypassing the limit.
        if (
          value.length > MINI_MAX_ARRAY_ELEMENTS &&
          (entryIsPrimitive || (this.params.metamaskV4Compat && entryIsStruct))
        ) {
          return true;
        }

        return value.some(entry => walkValue(entryTypeName, entry));
      }

      if (dynamicSize(typeName, value) > MINI_MAX_DYNAMIC_VALUE_BYTES) {
        return true;
      }

      if (typeof value === 'object' && isStructType(typeName)) {
        return item.types[typeName].some(({ name, type }) =>
          walkValue(type, (value as Record<string, unknown>)[name])
        );
      }

      return false;
    };

    const primaryType = item.primaryType as string;
    if (primaryType === 'EIP712Domain') {
      return walkValue('EIP712Domain', item.domain);
    }

    return walkValue('EIP712Domain', item.domain) || walkValue(primaryType, item.message);
  }

  supportSignTyped() {
    const deviceType = this.device.getCurrentDeviceType();
    if (DeviceModelToTypes.model_mini.includes(deviceType)) {
      const currentVersion = this.device.getCurrentFirmwareVersionString() ?? '0.0.0';
      const supportSignTypedVersion = '2.2.0';

      if (semver.lt(currentVersion, supportSignTypedVersion)) {
        return false;
      }
    }

    return true;
  }

  isOneKeyPro() {
    return this.device.getCurrentDeviceType() === EDeviceType.Pro;
  }

  private hasProOversizedValue(item?: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>) {
    if (!item?.types || !item.primaryType) return false;

    const getDynamicByteLength = (typeName: 'string' | 'bytes', value: unknown): number => {
      if (typeName === 'string') {
        return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
      }
      if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
        return value.byteLength;
      }
      if (typeof value === 'string') {
        return encodeData(typeName, value).length / 2;
      }
      return 0;
    };

    const walkValue = (typeName: string, value: unknown): boolean => {
      if (value == null) return false;

      if (/\[[0-9]*\]$/.test(typeName)) {
        if (!Array.isArray(value)) return false;
        const { entryTypeName } = parseArrayType(typeName);
        return value.some(entry => walkValue(entryTypeName, entry));
      }

      if (typeName === 'string' || typeName === 'bytes') {
        // Match the bytes sent in EthereumTypedDataValueAckOneKey, not JSON size.
        return getDynamicByteLength(typeName, value) > PRO_MAX_DYNAMIC_VALUE_BYTES;
      }

      if (typeof value === 'object' && item.types[typeName]) {
        return item.types[typeName].some(({ name, type }) =>
          walkValue(type, (value as Record<string, unknown>)[name])
        );
      }

      return false;
    };

    const primaryType = item.primaryType as string;
    if (primaryType === 'EIP712Domain') {
      return walkValue('EIP712Domain', item.domain);
    }

    return walkValue('EIP712Domain', item.domain) || walkValue(primaryType, item.message);
  }

  /**
   * Known oversized Pro values take the typed-hash route before requesting
   * structured signing. Keep one retry for firmware overflow or memory errors
   * not predicted by the size check. Only Pro is retried here: Touch is outside
   * this issue's scope and Pro2/Neo have their own Protocol V2 routing. Any other
   * failure (cancel, PIN, disconnect) is rethrown.
   */
  async signTypedDataWithTypedHashFallback() {
    try {
      return await this.signTypedData();
    } catch (error) {
      if (!isProTypedDataOverflowError(error)) {
        throw error;
      }

      Log.error(
        'EIP-712 structured signing was rejected by OneKey Pro firmware, retrying with typed hash',
        error
      );

      let hashes;
      try {
        hashes = getEIP712Hashes(this.params.data, this.params.metamaskV4Compat);
      } catch (hashError) {
        // Keep the original firmware failure when this payload cannot produce a
        // typed-hash digest, so the caller is not misled by a hashing error.
        Log.error('Unable to compute EIP-712 hashes for typed-hash fallback', hashError);
        throw error;
      }

      const response = await this.signTypedHash({
        typedCall: this.device.commands.typedCall.bind(this.device.commands),
        addressN: this.params.addressN,
        domainHash: formatAnyHex(hashes.domainHash),
        messageHash:
          hashes.messageHash === undefined ? undefined : formatAnyHex(hashes.messageHash),
        chainId: this.params.chainId,
      });

      return response.message;
    }
  }

  async run() {
    if (!this.device.features) {
      throw ERRORS.TypedError(
        'Device_InitializeFailed',
        'Device initialization failed. Please try again.'
      );
    }

    const { addressN, chainId } = this.params;

    // Classic1s / ClassicPure 3.14.0+, supported EthereumSignTypedDataOneKey
    const supportEip712OnClassic = existCapability(
      this.device.features,
      Enum_Capability.Capability_EthereumTypedData
    );

    // For Classic / Mini:
    // - If parsed typed-data capability is missing, keep using blind-sign.
    // - For Mini with parsed capability, add extra format checks before parsed signing.
    const deviceType = this.device.getCurrentDeviceType();
    if (
      DeviceModelToTypes.model_mini.includes(deviceType) &&
      (!supportEip712OnClassic || this.hasClassicFamilyTypedDataFormatViolations(this.params.data))
    ) {
      validateParams(this.params, [
        { name: 'domainHash', type: 'hexString', required: true },
        { name: 'messageHash', type: 'hexString', required: true },
      ]);

      const { domainHash, messageHash } = this.params;

      let response;
      if (this.supportSignTyped()) {
        response = await this.signTypedHash({
          typedCall: this.device.commands.typedCall.bind(this.device.commands),
          addressN,
          domainHash,
          messageHash,
          chainId,
        });
      } else {
        response = await this.device.commands.typedCall(
          'EthereumSignMessageEIP712',
          'EthereumMessageSignature',
          {
            address_n: addressN,
            domain_hash: domainHash ?? '',
            message_hash: messageHash ?? '',
          }
        );
      }

      return Promise.resolve(response.message);
    }

    const currentFirmwareVersion = this.device.getCurrentFirmwareVersionString();
    const proHasOversizedValue =
      this.isOneKeyPro() &&
      Boolean(
        currentFirmwareVersion &&
          semver.valid(currentFirmwareVersion) &&
          semver.gte(currentFirmwareVersion, '4.2.0')
      ) &&
      this.hasProOversizedValue(this.params.data);

    const hasLegacyBlindRoute =
      this.hasNestedArrays(this.params.data) || this.hasBiggerData(this.params.data);

    // Touch Pro Sign NestedArrays
    if (proHasOversizedValue || hasLegacyBlindRoute) {
      let { domainHash, messageHash } = this.params;
      if (proHasOversizedValue && !(hasLegacyBlindRoute && domainHash)) {
        const hashes = getEIP712Hashes(this.params.data, this.params.metamaskV4Compat);
        domainHash = formatAnyHex(hashes.domainHash);
        messageHash =
          hashes.messageHash === undefined ? undefined : formatAnyHex(hashes.messageHash);
      } else if (!proHasOversizedValue) {
        validateParams(this.params, [
          { name: 'domainHash', type: 'hexString', required: true },
          { name: 'messageHash', type: 'hexString', required: true },
        ]);
      }

      if (!domainHash) throw ERRORS.TypedError('Runtime', 'domainHash is required');

      const response = await this.signTypedHash({
        typedCall: this.device.commands.typedCall.bind(this.device.commands),
        addressN,
        domainHash,
        messageHash,
        chainId,
      });

      return Promise.resolve(response.message);
    }

    // For Touch、Pro we use EthereumSignTypedData
    if (this.isOneKeyPro()) {
      return this.signTypedDataWithTypedHashFallback();
    }
    return this.signTypedData();
  }
}
