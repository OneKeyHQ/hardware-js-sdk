import { EDeviceType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import transport from '@onekeyfe/hd-transport';

import EVMSignTypedData from '../src/api/evm/EVMSignTypedData';
import { getEIP712Hashes } from '../src/api/evm/eip712Hash';
import { formatAnyHex } from '../src/api/helpers/hexUtils';
import messagesJson from '../src/data/messages/messages.json';

import type { EthereumSignTypedDataMessage, EthereumSignTypedDataTypes } from '../src/types';

const { createMessageFromName, decodeProtobuf, encodeProtobuf, parseConfigure } = transport;
const typedHashMessages = parseConfigure(messagesJson as never);

// Mock the config module to avoid package.json resolution issues
jest.mock('../src/data/config', () => ({
  getSDKVersion: jest.fn(() => '1.0.0'),
  DEFAULT_DOMAIN: 'https://jssdk.onekey.so/1.0.0/',
}));

jest.mock('../src/data-manager/TransportManager', () => ({
  getProtocolV1MessageSchema: jest.fn(() => 'v1CurrentSchema'),
}));

jest.mock('../src/device/Device', () => ({
  Device: jest.fn(),
}));

function createMethod(
  data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>,
  metamaskV4Compat = true,
  hashes: { domainHash?: string; messageHash?: string } = {
    domainHash: '0xabcd',
    messageHash: '0x1234',
  }
): EVMSignTypedData {
  const method = new EVMSignTypedData({
    id: 1,
    payload: {
      method: 'evmSignTypedData',
      path: "m/44'/60'/0'/0/0",
      metamaskV4Compat,
      data,
      ...(hashes.domainHash !== undefined ? { domainHash: hashes.domainHash } : {}),
      ...(hashes.messageHash !== undefined ? { messageHash: hashes.messageHash } : {}),
    },
  });
  method.device = {
    commands: { typedCall: { bind: jest.fn() } },
  } as any;
  method.init();
  return method;
}

function createRunnableMethod(
  data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>,
  deviceType: EDeviceType,
  typedCall: jest.Mock,
  firmwareVersion = '4.2.0',
  hashes: { domainHash?: string; messageHash?: string } = {}
): EVMSignTypedData {
  const method = createMethod(data, true, hashes);
  method.device = {
    features: {},
    commands: { typedCall },
    getCurrentDeviceType: jest.fn(() => deviceType),
    getCurrentFirmwareVersionString: jest.fn(() => firmwareVersion),
    isProtocolV2: jest.fn(() => false),
  } as any;
  return method;
}

function buildLongStringData(
  textLength: number
): EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
      ],
      SpotTerms: [{ name: 'terms', type: 'string' }],
    },
    primaryType: 'SpotTerms',
    domain: { name: 'OneKey', version: '1' },
    message: { terms: 'a'.repeat(textLength) },
  } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
}

function baseDomain(): { EIP712Domain: { name: string; type: string }[] } {
  return { EIP712Domain: [{ name: 'name', type: 'string' }] };
}

describe('EVMSignTypedData — hasClassicFamilyTypedDataFormatViolations', () => {
  // ─── early return ───
  describe('early return', () => {
    it('returns false when types is missing', () => {
      const method = createMethod({ primaryType: 'Foo', domain: {}, message: {} } as any);
      expect(method.hasClassicFamilyTypedDataFormatViolations({} as any)).toBe(false);
    });

    it('returns false when primaryType is missing', () => {
      const method = createMethod({
        types: baseDomain(),
        domain: {},
        message: {},
      } as any);
      expect(method.hasClassicFamilyTypedDataFormatViolations({ types: baseDomain() } as any)).toBe(
        false
      );
    });
  });

  // ─── struct fields ───
  describe('struct fields limit (16)', () => {
    it('returns false with exactly 16 fields', () => {
      const fields = Array.from({ length: 16 }, (_, i) => ({
        name: `f${i}`,
        type: 'uint256',
      }));
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), MyStruct: fields },
        primaryType: 'MyStruct',
        domain: { name: 'test' },
        message: Object.fromEntries(fields.map(f => [f.name, '1'])),
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 17 fields', () => {
      const fields = Array.from({ length: 17 }, (_, i) => ({
        name: `f${i}`,
        type: 'uint256',
      }));
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), MyStruct: fields },
        primaryType: 'MyStruct',
        domain: { name: 'test' },
        message: Object.fromEntries(fields.map(f => [f.name, '1'])),
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── name length ───
  describe('name length limit (63)', () => {
    it('returns false with 63-char type name', () => {
      const longName = 'A'.repeat(63);
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), [longName]: [{ name: 'x', type: 'uint256' }] },
        primaryType: longName,
        domain: { name: 'test' },
        message: { x: '1' },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 64-char type name', () => {
      const longName = 'A'.repeat(64);
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), [longName]: [{ name: 'x', type: 'uint256' }] },
        primaryType: longName,
        domain: { name: 'test' },
        message: { x: '1' },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });

    it('returns true with 64-char field name', () => {
      const longFieldName = 'f'.repeat(64);
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Foo: [{ name: longFieldName, type: 'uint256' }] },
        primaryType: 'Foo',
        domain: { name: 'test' },
        message: { [longFieldName]: '1' },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── access path depth ───
  describe('access path depth limit (6)', () => {
    it('returns false for depth exactly 6 (root + domain + 4 nested structs)', () => {
      // depth: root(1) + EIP712Domain or primaryType
      // primaryType path: root(1) + D(1) + C(1) + B(1) + A(1) + uint256(1) = 6
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          D: [{ name: 'c', type: 'C' }],
          C: [{ name: 'b', type: 'B' }],
          B: [{ name: 'a', type: 'A' }],
          A: [{ name: 'val', type: 'uint256' }],
        },
        primaryType: 'D',
        domain: { name: 'test' },
        message: { c: { b: { a: { val: '1' } } } },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true when depth exceeds 6', () => {
      // depth: root(1) + E(1) + D(1) + C(1) + B(1) + A(1) + uint256(1) = 7
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          E: [{ name: 'd', type: 'D' }],
          D: [{ name: 'c', type: 'C' }],
          C: [{ name: 'b', type: 'B' }],
          B: [{ name: 'a', type: 'A' }],
          A: [{ name: 'val', type: 'uint256' }],
        },
        primaryType: 'E',
        domain: { name: 'test' },
        message: { d: { c: { b: { a: { val: '1' } } } } },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });

    it('returns true for cyclic type references', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          NodeA: [{ name: 'next', type: 'NodeB' }],
          NodeB: [{ name: 'next', type: 'NodeA' }],
        },
        primaryType: 'NodeA',
        domain: { name: 'test' },
        message: { next: { next: {} } },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── custom dependency structs ───
  describe('custom dependency structs limit (8)', () => {
    it('returns false with exactly 8 dep structs', () => {
      const types: EthereumSignTypedDataTypes = { ...baseDomain() };
      const message: Record<string, string> = {};
      const fields: { name: string; type: string }[] = [];
      for (let i = 1; i <= 8; i++) {
        const depName = `Dep${i}`;
        types[depName] = [{ name: 'v', type: 'uint256' }];
        fields.push({ name: `d${i}`, type: depName });
        message[`d${i}`] = JSON.stringify({ v: '1' });
      }
      types.Root = fields;
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types,
        primaryType: 'Root',
        domain: { name: 'test' },
        message,
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 9 dep structs', () => {
      const types: EthereumSignTypedDataTypes = { ...baseDomain() };
      const message: Record<string, string> = {};
      const fields: { name: string; type: string }[] = [];
      for (let i = 1; i <= 9; i++) {
        const depName = `Dep${i}`;
        types[depName] = [{ name: 'v', type: 'uint256' }];
        fields.push({ name: `d${i}`, type: depName });
        message[`d${i}`] = JSON.stringify({ v: '1' });
      }
      types.Root = fields;
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types,
        primaryType: 'Root',
        domain: { name: 'test' },
        message,
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── dynamic value size (string) ───
  describe('dynamic value size — string (1536 bytes)', () => {
    it('returns false with exactly 1536 bytes', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Note: [{ name: 'text', type: 'string' }] },
        primaryType: 'Note',
        domain: { name: 'test' },
        message: { text: 'a'.repeat(1536) },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 1537 bytes', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Note: [{ name: 'text', type: 'string' }] },
        primaryType: 'Note',
        domain: { name: 'test' },
        message: { text: 'a'.repeat(1537) },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── dynamic value size (bytes) ───
  describe('dynamic value size — bytes (1536 bytes)', () => {
    it('returns false with exactly 1536 bytes hex', () => {
      // 1536 bytes = 3072 hex chars
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Blob: [{ name: 'raw', type: 'bytes' }] },
        primaryType: 'Blob',
        domain: { name: 'test' },
        message: { raw: `0x${'ab'.repeat(1536)}` },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 1537 bytes hex', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Blob: [{ name: 'raw', type: 'bytes' }] },
        primaryType: 'Blob',
        domain: { name: 'test' },
        message: { raw: `0x${'ab'.repeat(1537)}` },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });

    it('returns false for bytes without 0x prefix at exactly 1536 bytes', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), Blob: [{ name: 'raw', type: 'bytes' }] },
        primaryType: 'Blob',
        domain: { name: 'test' },
        message: { raw: 'ab'.repeat(1536) },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });
  });

  // ─── array elements ───
  describe('array elements limit (24)', () => {
    it('returns false with 24 primitive elements', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), List: [{ name: 'items', type: 'uint256[]' }] },
        primaryType: 'List',
        domain: { name: 'test' },
        message: { items: Array.from({ length: 24 }, (_, i) => String(i)) },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 25 primitive elements', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: { ...baseDomain(), List: [{ name: 'items', type: 'uint256[]' }] },
        primaryType: 'List',
        domain: { name: 'test' },
        message: { items: Array.from({ length: 25 }, (_, i) => String(i)) },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });

    it('returns true with 25 struct elements in V4 mode', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Item: [{ name: 'v', type: 'uint256' }],
          List: [{ name: 'items', type: 'Item[]' }],
        },
        primaryType: 'List',
        domain: { name: 'test' },
        message: { items: Array.from({ length: 25 }, () => ({ v: '1' })) },
      };
      const method = createMethod(data, true);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });

    it('returns false with 25 struct elements in non-V4 mode', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Item: [{ name: 'v', type: 'uint256' }],
          List: [{ name: 'items', type: 'Item[]' }],
        },
        primaryType: 'List',
        domain: { name: 'test' },
        message: { items: Array.from({ length: 25 }, () => ({ v: '1' })) },
      };
      const method = createMethod(data, false);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });
  });

  // ─── array type fields ───
  describe('total array type fields limit (24)', () => {
    it('returns false with exactly 24 array type fields across structs', () => {
      const types: EthereumSignTypedDataTypes = { ...baseDomain() };
      // Spread 24 array fields across 2 structs (12 each) to stay under the 16-field limit
      const fieldsA: { name: string; type: string }[] = [];
      const fieldsB: { name: string; type: string }[] = [];
      for (let i = 0; i < 12; i++) {
        fieldsA.push({ name: `a${i}`, type: 'uint256[]' });
        fieldsB.push({ name: `b${i}`, type: 'uint256[]' });
      }
      types.PartA = fieldsA;
      types.PartB = fieldsB;
      types.Root = [
        { name: 'partA', type: 'PartA' },
        { name: 'partB', type: 'PartB' },
      ];
      const messageA: Record<string, string[]> = {};
      const messageB: Record<string, string[]> = {};
      fieldsA.forEach(f => {
        messageA[f.name] = ['1'];
      });
      fieldsB.forEach(f => {
        messageB[f.name] = ['1'];
      });
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types,
        primaryType: 'Root',
        domain: { name: 'test' },
        message: { partA: messageA, partB: messageB },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });

    it('returns true with 25 array type fields', () => {
      const types: EthereumSignTypedDataTypes = { ...baseDomain() };
      const fieldsA: { name: string; type: string }[] = [];
      const fieldsB: { name: string; type: string }[] = [];
      const message: Record<string, unknown> = {};
      for (let i = 0; i < 13; i++) {
        fieldsA.push({ name: `a${i}`, type: 'uint256[]' });
        message[`a${i}`] = ['1'];
      }
      for (let i = 0; i < 12; i++) {
        fieldsB.push({ name: `b${i}`, type: 'uint256[]' });
      }
      types.PartA = fieldsA;
      types.PartB = fieldsB;
      types.Root = [
        { name: 'partA', type: 'PartA' },
        { name: 'partB', type: 'PartB' },
      ];
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types,
        primaryType: 'Root',
        domain: { name: 'test' },
        message: { partA: message, partB: {} },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── happy path — no violations ───
  describe('no violations', () => {
    it('returns false for a simple valid message', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Transfer: [
            { name: 'to', type: 'address' },
            { name: 'amount', type: 'uint256' },
          ],
        },
        primaryType: 'Transfer',
        domain: { name: 'MyApp' },
        message: {
          to: '0x1234567890123456789012345678901234567890',
          amount: '1000000',
        },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });
  });

  // ─── dynamic value in nested struct ───
  describe('dynamic value in nested struct', () => {
    it('returns true when a nested struct field exceeds dynamic value limit', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Inner: [{ name: 'memo', type: 'string' }],
          Outer: [{ name: 'inner', type: 'Inner' }],
        },
        primaryType: 'Outer',
        domain: { name: 'test' },
        message: { inner: { memo: 'x'.repeat(1537) } },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── array with nested struct containing large string ───
  describe('array with nested large value', () => {
    it('returns true when array entry struct has oversized string', () => {
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Entry: [{ name: 'data', type: 'string' }],
          Root: [{ name: 'entries', type: 'Entry[]' }],
        },
        primaryType: 'Root',
        domain: { name: 'test' },
        message: {
          entries: [{ data: 'ok' }, { data: 'b'.repeat(1537) }],
        },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(true);
    });
  });

  // ─── depth with array type ───
  describe('depth counting with array types', () => {
    it('counts array as additional depth level', () => {
      // root(1) + Outer(1) + Inner[](1) + Inner(1) + Sub(1) + uint256(1) = 6 ✓ OK
      const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
        types: {
          ...baseDomain(),
          Sub: [{ name: 'val', type: 'uint256' }],
          Inner: [{ name: 'sub', type: 'Sub' }],
          Outer: [{ name: 'inners', type: 'Inner[]' }],
        },
        primaryType: 'Outer',
        domain: { name: 'test' },
        message: { inners: [{ sub: { val: '1' } }] },
      };
      const method = createMethod(data);
      expect(method.hasClassicFamilyTypedDataFormatViolations(data)).toBe(false);
    });
  });
});

describe('EVMSignTypedData — OneKey Pro Safe Protocol V1', () => {
  it('收到 Pro 的 Safe 请求后按 EthereumGnosisSafeTxAck 字段回传', async () => {
    const data = {
      types: {
        EIP712Domain: [
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        SafeTx: [
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'data', type: 'bytes' },
          { name: 'operation', type: 'uint8' },
          { name: 'safeTxGas', type: 'uint256' },
          { name: 'baseGas', type: 'uint256' },
          { name: 'gasPrice', type: 'uint256' },
          { name: 'gasToken', type: 'address' },
          { name: 'refundReceiver', type: 'address' },
          { name: 'nonce', type: 'uint256' },
        ],
      },
      primaryType: 'SafeTx',
      domain: {
        chainId: '0x89',
        verifyingContract: '0x673f21761c5400531a37554a602fe0407addd0dd',
      },
      message: {
        to: '0x5618207d27d78f09f61a5d92190d58c453feb4b7',
        value: '1000',
        data: '0x001234',
        operation: '1',
        safeTxGas: '256',
        baseGas: '0',
        gasPrice: '15',
        gasToken: '0x0000000000000000000000000000000000000000',
        refundReceiver: '0x0000000000000000000000000000000000000000',
        nonce: '2',
      },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
    const method = createMethod(data);
    const typedCall = jest.fn().mockResolvedValue({
      type: 'EthereumTypedDataSignatureOneKey',
      message: {
        address: '0x5618207d27d78f09f61a5d92190d58c453feb4b7',
        signature: 'abcd',
      },
    });

    const result = await method.handleSignTypedData({
      typedCall: typedCall as any,
      signData: data,
      response: { type: 'EthereumGnosisSafeTxRequest', message: {} } as any,
      supportTrezor: false,
    });

    expect(typedCall).toHaveBeenCalledWith(
      'EthereumGnosisSafeTxAck',
      ['EthereumTypedDataSignature', 'EthereumTypedDataSignatureOneKey'],
      {
        to: '0x5618207d27d78f09f61a5d92190d58c453feb4b7',
        value: '03e8',
        data: '1234',
        operation: 1,
        safeTxGas: '0100',
        baseGas: '00',
        gasPrice: '0f',
        gasToken: '0x0000000000000000000000000000000000000000',
        refundReceiver: '0x0000000000000000000000000000000000000000',
        nonce: '02',
        chain_id: 137,
        verifyingContract: '0x673f21761c5400531a37554a602fe0407addd0dd',
      }
    );
    expect(result).toEqual({
      address: '0x5618207d27d78f09f61a5d92190d58c453feb4b7',
      signature: 'abcd',
    });
  });
});

describe('EVMSignTypedData — Protocol V2 data size routing', () => {
  const buildSafeTxData = (
    dataSize: number
  ): EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> =>
    ({
      types: {
        EIP712Domain: [],
        SafeTx: [{ name: 'data', type: 'bytes' }],
      },
      primaryType: 'SafeTx',
      domain: {},
      message: { data: `0x${'ab'.repeat(dataSize)}` },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>);

  test.each([EDeviceType.Pro2, EDeviceType.Neo])(
    'keeps SafeTx data up to 1536 bytes on the structured route for %s',
    deviceType => {
      const data = buildSafeTxData(1316);
      const method = createMethod(data);
      method.device.getCurrentDeviceType = jest.fn(() => deviceType);
      method.device.getCurrentFirmwareVersionString = jest.fn(() => '1.0.0');

      expect(method.hasBiggerData(data)).toBe(false);
      expect(method.hasBiggerData(buildSafeTxData(1536))).toBe(false);
    }
  );

  test.each([EDeviceType.Pro2, EDeviceType.Neo])(
    'falls back to the hash route above 1536 bytes for %s',
    deviceType => {
      const data = buildSafeTxData(1537);
      const method = createMethod(data);
      method.device.getCurrentDeviceType = jest.fn(() => deviceType);
      method.device.getCurrentFirmwareVersionString = jest.fn(() => '1.0.0');

      expect(method.hasBiggerData(data)).toBe(true);
    }
  );
});

describe('EIP-712 typed hash helpers', () => {
  it('computes the canonical EIP-712 Mail domain separator and message hash', () => {
    const data = {
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        Person: [
          { name: 'name', type: 'string' },
          { name: 'wallet', type: 'address' },
        ],
        Mail: [
          { name: 'from', type: 'Person' },
          { name: 'to', type: 'Person' },
          { name: 'contents', type: 'string' },
        ],
      },
      primaryType: 'Mail',
      domain: {
        name: 'Ether Mail',
        version: '1',
        chainId: 1,
        verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
      },
      message: {
        from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' },
        to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' },
        contents: 'Hello, Bob!',
      },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    expect(getEIP712Hashes(data)).toEqual({
      domainHash: '0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f',
      messageHash: '0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e',
    });
  });

  it('matches MetaMask V4 and strict EIP-712 struct-array encodings', () => {
    const data = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Item: [
          { name: 'a', type: 'uint256' },
          { name: 'b', type: 'address' },
        ],
        Root: [{ name: 'items', type: 'Item[]' }],
      },
      primaryType: 'Root',
      domain: { name: 'x' },
      message: {
        items: [
          { a: 1, b: '0x1111111111111111111111111111111111111111' },
          { a: 2, b: '0x2222222222222222222222222222222222222222' },
        ],
      },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    expect(getEIP712Hashes(data, true).messageHash).toBe(
      '0x3351c3c6f8a97b850e32f88f996059bd577774380e01941048e77d8b2e5c52d6'
    );
    expect(getEIP712Hashes(data, false).messageHash).toBe(
      '0xa07452a3a3d4c2ca88f7ce454a0ce82148b2612a87e6c8a55f236627edba474c'
    );
  });

  it('returns only the domain hash for a domain-only payload', () => {
    const data = {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }] },
      primaryType: 'EIP712Domain',
      domain: { name: 'x' },
      message: {},
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    expect(getEIP712Hashes(data)).toEqual({
      domainHash: '0xb1b277d1bb978b94696ae7c475e4f8953aa39b5d19a386e45f299e1604ae66ff',
    });
  });

  it('rejects integer values outside the declared type width', () => {
    const data = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Value: [{ name: 'v', type: 'uint8' }],
      },
      primaryType: 'Value',
      domain: { name: 'x' },
      message: { v: 256 },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    expect(() => getEIP712Hashes(data)).toThrow('out of range for uint8');
  });

  it('does not infer domain fields when the domain type is declared empty', () => {
    const data = {
      types: { EIP712Domain: [] },
      primaryType: 'EIP712Domain',
      domain: { name: 'x' },
      message: {},
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    expect(getEIP712Hashes(data)).toEqual({
      domainHash: '0x6192106f129ce05c9075d319c1fa6ea9b3ae37cbd0c1ef92e2be7137bb07baa1',
    });
  });
});

describe('EVMSignTypedData — OneKey Pro typed-hash fallback', () => {
  const signatureMessage = {
    address: '0x5618207d27d78f09f61a5d92190d58c453feb4b7',
    signature: '0xabcd',
  };

  test.each([
    'Failure_DataError,Invalid length, bigger than 1536',
    'Failure_DataError,Invalid length, bigger than 1024',
    'Failure_ProcessError,Not enough memory',
    'Failure_DataError,Out of memory',
    'Failure_ProcessError,MemoryError',
    'Failure_ProcessError,memory allocation failed',
  ])('falls back to typed hash after Pro rejects with "%s"', async errorMessage => {
    const data = buildLongStringData(1024);
    const typedCall = jest
      .fn()
      .mockRejectedValueOnce(ERRORS.TypedError(HardwareErrorCode.RuntimeError, errorMessage))
      .mockResolvedValueOnce({
        type: 'EthereumTypedDataSignatureOneKey',
        message: signatureMessage,
      });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);
    const expectedHashes = getEIP712Hashes(data);

    const result = await method.run();
    const domainHash = formatAnyHex(expectedHashes.domainHash);
    const messageHash = formatAnyHex(expectedHashes.messageHash);
    const fallbackPayload = typedCall.mock.calls[1][2] as {
      domain_separator_hash: string;
      message_hash: string;
    };
    const { Message } = createMessageFromName(typedHashMessages, 'EthereumSignTypedHashOneKey');
    const encoded = encodeProtobuf(Message, fallbackPayload);
    const decoded = decodeProtobuf(Message, encoded);

    expect(result).toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledTimes(2);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
    expect(domainHash).toHaveLength(64);
    expect(messageHash).toHaveLength(64);
    expect(domainHash.startsWith('0x')).toBe(false);
    expect(Buffer.from(fallbackPayload.domain_separator_hash, 'hex')).toHaveLength(32);
    expect(Buffer.from(fallbackPayload.message_hash, 'hex')).toHaveLength(32);
    expect(Buffer.from(String(decoded.domain_separator_hash), 'hex')).toHaveLength(32);
    expect(Buffer.from(String(decoded.message_hash), 'hex')).toHaveLength(32);
    expect(String(decoded.domain_separator_hash).replace(/^0x/i, '')).toBe(domainHash);
    expect(String(decoded.message_hash).replace(/^0x/i, '')).toBe(messageHash);
    expect(typedCall).toHaveBeenNthCalledWith(
      2,
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: domainHash,
        message_hash: messageHash,
      })
    );
  });

  test.each([64, 2048])('does not retry when the user cancels a %s-byte value', async length => {
    const data = buildLongStringData(length);
    const cancellation = ERRORS.TypedError(HardwareErrorCode.ActionCancelled);
    const typedCall = jest.fn().mockRejectedValueOnce(cancellation);
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toBe(cancellation);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe(
      length > 1536 ? 'EthereumSignTypedHashOneKey' : 'EthereumSignTypedDataOneKey'
    );
  });

  test.each([
    'string',
    'UTF-8 string',
    'bytes',
    'domain',
    'nested struct array',
    'nested arrays',
    'string array',
    'data field',
    'domain only',
  ])('selects typed hash before sending an oversized %s', async field => {
    const data = buildLongStringData(1537);
    if (field === 'UTF-8 string') data.message.terms = '测'.repeat(513);
    if (field === 'bytes') {
      data.types.SpotTerms = [{ name: 'terms', type: 'bytes' }];
      data.message.terms = `0x${'ab'.repeat(1537)}`;
    }
    if (field === 'domain' || field === 'domain only') {
      data.domain.name = 'a'.repeat(1537);
      data.message.terms = 'short';
      if (field === 'domain only') {
        data.primaryType = 'EIP712Domain';
        data.message = {};
      }
    }
    if (field === 'nested struct array') {
      data.types.Item = [{ name: 'content', type: 'string' }];
      data.types.SpotTerms = [{ name: 'terms', type: 'Item[1]' }];
      data.message.terms = [{ content: 'a'.repeat(1537) }];
    }
    if (field === 'string array') {
      data.types.SpotTerms = [{ name: 'terms', type: 'string[]' }];
      data.message.terms = ['short', 'a'.repeat(1537)];
    }
    if (field === 'nested arrays') {
      data.types.SpotTerms = [{ name: 'terms', type: 'string[][]' }];
      data.message.terms = [['a'.repeat(1537)]];
    }
    if (field === 'data field') {
      data.types.SpotTerms = [{ name: 'data', type: 'bytes' }];
      data.message = { data: `0x${'ab'.repeat(1537)}` };
    }
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignatureOneKey',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall, '4.21.0');
    const hashes = getEIP712Hashes(data);

    await expect(method.run()).resolves.toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: formatAnyHex(hashes.domainHash),
        message_hash:
          hashes.messageHash === undefined ? undefined : formatAnyHex(hashes.messageHash),
      })
    );
  });

  test.each(['string', 'UTF-8 string', 'bytes', 'combined fields'])(
    'keeps the structured route for %s within the per-value limit',
    async field => {
      const data = buildLongStringData(1536);
      if (field === 'UTF-8 string') data.message.terms = '测'.repeat(512);
      if (field === 'bytes') {
        data.types.SpotTerms = [{ name: 'terms', type: 'bytes' }];
        data.message.terms = `0x${'ab'.repeat(1536)}`;
      }
      if (field === 'combined fields') {
        data.domain.name = 'b'.repeat(1536);
      }
      const typedCall = jest.fn().mockResolvedValueOnce({
        type: 'EthereumTypedDataSignatureOneKey',
        message: signatureMessage,
      });
      const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

      await expect(method.run()).resolves.toEqual(signatureMessage);
      expect(typedCall).toHaveBeenCalledTimes(1);
      expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
    }
  );

  it('does not fall back when the PIN is invalid', async () => {
    const data = buildLongStringData(2048);
    const pinError = ERRORS.TypedError(HardwareErrorCode.PinInvalid);
    const typedCall = jest.fn().mockRejectedValueOnce(pinError);
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toBe(pinError);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  test.each([64, 2048])('does not retry after disconnection with a %s-byte value', async length => {
    const disconnected = ERRORS.TypedError(HardwareErrorCode.DeviceNotFound);
    const typedCall = jest.fn().mockRejectedValueOnce(disconnected);
    const method = createRunnableMethod(buildLongStringData(length), EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toBe(disconnected);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it('keeps the structured path for normal-length data', async () => {
    const data = buildLongStringData(64);
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignatureOneKey',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    const result = await method.run();

    expect(result).toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
    expect(typedCall.mock.calls[0][2]).toEqual(
      expect.objectContaining({ primary_type: 'SpotTerms' })
    );
  });

  it('does not retry non-Pro devices with the same firmware error', async () => {
    const data = buildLongStringData(2048);
    const overflowError = ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'Failure_DataError,Invalid length, bigger than 1536'
    );
    const typedCall = jest.fn().mockRejectedValueOnce(overflowError);
    const method = createRunnableMethod(data, EDeviceType.Touch, typedCall);

    await expect(method.run()).rejects.toBe(overflowError);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it('keeps the firmware error when the fallback hash cannot be computed', async () => {
    const data = buildLongStringData(2048);
    data.types.SpotTerms = [{ name: 'terms', type: 'unsupported' }];
    const overflowError = ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'Failure_DataError,Invalid length, bigger than 1536'
    );
    const typedCall = jest.fn().mockRejectedValueOnce(overflowError);
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toBe(overflowError);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it('does not blindly sign a short bytesN value on the typed-hash fallback', async () => {
    const data = buildLongStringData(1024);
    data.types.SpotTerms = [
      { name: 'terms', type: 'string' },
      { name: 'tag', type: 'bytes4' },
    ];
    data.message.tag = '0xdeadbe';
    const overflowError = ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'Failure_DataError,Invalid length, bigger than 1536'
    );
    const typedCall = jest.fn().mockRejectedValueOnce(overflowError);
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toBe(overflowError);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
  });

  it('rejects invalid bytesN before sending an oversized payload for typed-hash signing', async () => {
    const data = buildLongStringData(2048);
    data.types.SpotTerms.push({ name: 'tag', type: 'bytes4' });
    data.message.tag = '0xdeadbe';
    const typedCall = jest.fn();
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    await expect(method.run()).rejects.toThrow();
    expect(typedCall).not.toHaveBeenCalled();
  });

  it('pre-routes oversized Uint8Array bytes on Pro without crashing in size check', async () => {
    const data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Blob: [{ name: 'payload', type: 'bytes' }],
      },
      primaryType: 'Blob',
      domain: { name: 'Extended' },
      message: { payload: new Uint8Array(2048).fill(0xab) },
    };
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignature',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall);

    const result = await method.run();

    expect(result).toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedHashOneKey');
  });

  it('does not throw when Pro firmware version string is non-semver', async () => {
    const data = buildLongStringData(64);
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignature',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall, 'custom-dev-build');

    const result = await method.run();

    expect(result).toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
  });

  it('recomputes hashes for oversized non-legacy Pro payload even when caller passed dummy hashes', async () => {
    const data = buildLongStringData(2048);
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignatureOneKey',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall, '4.21.0', {
      domainHash: '0xabcd',
      messageHash: '0x1234',
    });
    const expectedHashes = getEIP712Hashes(data);

    await expect(method.run()).resolves.toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: formatAnyHex(expectedHashes.domainHash),
        message_hash: formatAnyHex(expectedHashes.messageHash),
      })
    );
  });

  it('preserves caller-supplied hashes for legacy blind-sign routes (oversized message.data)', async () => {
    const data = buildLongStringData(1537);
    data.types.SpotTerms = [{ name: 'data', type: 'bytes' }];
    data.message = { data: `0x${'ab'.repeat(1537)}` };
    const suppliedDomainHash = '11'.repeat(32);
    const suppliedMessageHash = '22'.repeat(32);
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignatureOneKey',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall, '4.21.0', {
      domainHash: `0x${suppliedDomainHash}`,
      messageHash: `0x${suppliedMessageHash}`,
    });

    await expect(method.run()).resolves.toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: suppliedDomainHash,
        message_hash: suppliedMessageHash,
      })
    );
  });

  it('signs oversized Pro V4 payload containing a nullable struct field', async () => {
    const data = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Attachment: [{ name: 'note', type: 'string' }],
        Order: [
          { name: 'terms', type: 'string' },
          { name: 'attachment', type: 'Attachment' },
        ],
      },
      primaryType: 'Order',
      domain: { name: 'OneKey' },
      message: {
        terms: 'a'.repeat(1600),
        attachment: null,
      },
    } as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
    const typedCall = jest.fn().mockResolvedValueOnce({
      type: 'EthereumTypedDataSignatureOneKey',
      message: signatureMessage,
    });
    const method = createRunnableMethod(data, EDeviceType.Pro, typedCall, '4.21.0');
    const expectedHashes = getEIP712Hashes(data, true);

    await expect(method.run()).resolves.toEqual(signatureMessage);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: formatAnyHex(expectedHashes.domainHash),
        message_hash: formatAnyHex(expectedHashes.messageHash),
      })
    );
  });
});
