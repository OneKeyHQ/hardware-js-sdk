import { EDeviceType, ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import transport from '@onekeyfe/hd-transport';

import EVMSignTypedData from '../src/api/evm/EVMSignTypedData';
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

function createRunnableMethod({
  data,
  deviceType,
  typedCall,
  firmwareVersion = '4.4.0',
  metamaskV4Compat = true,
  hashes = {},
}: {
  data: EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
  deviceType: EDeviceType;
  typedCall: jest.Mock;
  firmwareVersion?: string;
  metamaskV4Compat?: boolean;
  hashes?: { domainHash?: string; messageHash?: string };
}): EVMSignTypedData {
  const method = createMethod(data, metamaskV4Compat, hashes);
  method.device = {
    features: {},
    commands: { typedCall },
    getCurrentDeviceType: jest.fn(() => deviceType),
    getCurrentFirmwareVersionString: jest.fn(() => firmwareVersion),
    isProtocolV2: jest.fn(() => false),
  } as any;
  return method;
}

function buildSpotTermsData(
  terms: string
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
    domain: { name: 'Extended', version: '1' },
    message: { terms },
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

describe('EVMSignTypedData — OneKey Pro oversized EIP-712 typed-hash routing (OK-66706)', () => {
  const DOMAIN_HASH = `0x${'11'.repeat(32)}`;
  const MESSAGE_HASH = `0x${'22'.repeat(32)}`;
  const STRIPPED_DOMAIN_HASH = '11'.repeat(32);
  const STRIPPED_MESSAGE_HASH = '22'.repeat(32);

  const mockSignatureResponse = {
    type: 'EthereumTypedDataSignatureOneKey',
    message: { address: '0x1234567890abcdef1234567890abcdef12345678', signature: '0xsig' },
  };

  it('pre-routes oversized string (>1536 bytes on Pro >= 4.4.0) to signTypedHash with caller-supplied hashes', async () => {
    const typedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const data = buildSpotTermsData('a'.repeat(1537));
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    const result = await method.run();

    expect(result).toEqual(mockSignatureResponse.message);
    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      {
        address_n: [0x8000002c, 0x8000003c, 0x80000000, 0, 0],
        domain_separator_hash: STRIPPED_DOMAIN_HASH,
        message_hash: STRIPPED_MESSAGE_HASH,
        chain_id: undefined,
      }
    );

    // Verify the stripped hashes survive the real protobuf serialization boundary.
    const [, , payload] = typedCall.mock.calls[0];
    const { Message } = createMessageFromName(typedHashMessages, 'EthereumSignTypedHashOneKey');
    const encoded = encodeProtobuf(Message, payload);
    const decoded = decodeProtobuf(Message, encoded) as {
      domain_separator_hash: string;
      message_hash: string;
    };
    expect(decoded.domain_separator_hash).toBe(STRIPPED_DOMAIN_HASH);
    expect(decoded.message_hash).toBe(STRIPPED_MESSAGE_HASH);
  });

  it('counts UTF-8 byte length rather than UTF-16 code units for multi-byte strings', async () => {
    const typedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    // 600 CJK characters = 1800 UTF-8 bytes (> 1536), even though .length is 600.
    const data = buildSpotTermsData('测'.repeat(600));
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.10.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    await method.run();

    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedHashOneKey');
  });

  it('detects oversized bytes in nested structs and arrays (hex string and Uint8Array)', () => {
    const nestedHexData = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Inner: [{ name: 'payload', type: 'bytes' }],
        Outer: [{ name: 'items', type: 'Inner[]' }],
      },
      primaryType: 'Outer',
      domain: { name: 'OneKey' },
      message: {
        items: [{ payload: '0x1234' }, { payload: `0x${'ab'.repeat(1537)}` }],
      },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const hexMethod = createRunnableMethod({
      data: nestedHexData,
      deviceType: EDeviceType.Pro,
      typedCall: jest.fn(),
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });
    expect(hexMethod.hasProOversizedValue(nestedHexData)).toBe(true);

    const uint8Data = {
      ...nestedHexData,
      message: { items: [{ payload: new Uint8Array(1537) }] },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
    expect(hexMethod.hasProOversizedValue(uint8Data)).toBe(true);

    const okData = {
      ...nestedHexData,
      message: { items: [{ payload: `0x${'ab'.repeat(1536)}` }] },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;
    expect(hexMethod.hasProOversizedValue(okData)).toBe(false);
  });

  it('uses the 1024-byte threshold on Pro firmware below 4.4.0', async () => {
    const typedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const data = buildSpotTermsData('a'.repeat(1025));

    const method43 = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.3.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });
    expect(method43.hasProOversizedValue(data)).toBe(true);
    await method43.run();
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedHashOneKey');

    const method44 = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall: jest.fn().mockResolvedValue(mockSignatureResponse),
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });
    expect(method44.hasProOversizedValue(data)).toBe(false);
  });

  it('throws CallMethodNeedUpgradeFirmware on Pro firmware below 4.2.0 when oversized', async () => {
    const typedCall = jest.fn();
    const data = buildSpotTermsData('a'.repeat(1025));
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.1.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    await expect(method.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.CallMethodNeedUpgradeFirmware,
    });
    expect(typedCall).not.toHaveBeenCalled();
  });

  it('keeps normal-length payloads on Pro structured signing', async () => {
    const typedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const data = buildSpotTermsData('a'.repeat(1536));
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    await method.run();

    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
  });

  it('does not silently blind-sign when caller omits domainHash/messageHash (opt-out)', async () => {
    const typedCall = jest.fn();
    const data = buildSpotTermsData('a'.repeat(2000));
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: {},
    });

    await expect(method.run()).rejects.toMatchObject({
      errorCode: HardwareErrorCode.CallMethodInvalidParameter,
    });
    expect(typedCall).not.toHaveBeenCalled();
  });

  it('ignores unused message fields on domain-only payloads and allows omitted messageHash', async () => {
    const domainOnlySmall = {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }] },
      primaryType: 'EIP712Domain',
      domain: { name: 'OneKey' },
      message: { unused: 'x'.repeat(3000) },
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const smallTypedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const smallMethod = createRunnableMethod({
      data: domainOnlySmall,
      deviceType: EDeviceType.Pro,
      typedCall: smallTypedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH },
    });
    expect(smallMethod.hasProOversizedValue(domainOnlySmall)).toBe(false);
    await smallMethod.run();
    expect(smallTypedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');

    const domainOnlyOversized = {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }] },
      primaryType: 'EIP712Domain',
      domain: { name: 'x'.repeat(2000) },
      message: {},
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const bigTypedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const bigMethod = createRunnableMethod({
      data: domainOnlyOversized,
      deviceType: EDeviceType.Pro,
      typedCall: bigTypedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH },
    });
    await bigMethod.run();
    expect(bigTypedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: STRIPPED_DOMAIN_HASH,
        message_hash: undefined,
      })
    );
  });

  it('preserves caller-supplied hashes for oversized message.data (never overwrites)', async () => {
    const typedCall = jest.fn().mockResolvedValue(mockSignatureResponse);
    const data = {
      types: {
        EIP712Domain: [{ name: 'salt', type: 'bytes32' }],
        Call: [{ name: 'data', type: 'bytes' }],
      },
      primaryType: 'Call',
      domain: { salt: new ArrayBuffer(32) },
      message: { data: `0x${'ab'.repeat(2000)}` },
    } as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    await method.run();

    expect(typedCall).toHaveBeenCalledTimes(1);
    expect(typedCall).toHaveBeenCalledWith(
      'EthereumSignTypedHashOneKey',
      'EthereumTypedDataSignatureOneKey',
      expect.objectContaining({
        domain_separator_hash: STRIPPED_DOMAIN_HASH,
        message_hash: STRIPPED_MESSAGE_HASH,
      })
    );
  });

  it.each([
    'Invalid length, bigger than 1536',
    'Invalid length, bigger than 1024',
    'Not enough memory',
    'Out of memory',
    'MemoryError',
    'memory allocation failed',
  ])(
    'retries once via caller-supplied typed hash when Pro structured signing fails with "%s"',
    async errorMessage => {
      const typedCall = jest
        .fn()
        .mockRejectedValueOnce(ERRORS.TypedError(HardwareErrorCode.RuntimeError, errorMessage))
        .mockResolvedValueOnce(mockSignatureResponse);

      const data = buildSpotTermsData('short terms');
      const method = createRunnableMethod({
        data,
        deviceType: EDeviceType.Pro,
        typedCall,
        firmwareVersion: '4.4.0',
        hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
      });

      const result = await method.run();

      expect(result).toEqual(mockSignatureResponse.message);
      expect(typedCall).toHaveBeenCalledTimes(2);
      expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
      expect(typedCall.mock.calls[1][0]).toBe('EthereumSignTypedHashOneKey');
      expect(typedCall.mock.calls[1][2]).toMatchObject({
        domain_separator_hash: STRIPPED_DOMAIN_HASH,
        message_hash: STRIPPED_MESSAGE_HASH,
      });
    }
  );

  it('rethrows Pro overflow error without fallback when caller omitted hashes', async () => {
    const firmwareError = ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'Invalid length, bigger than 1536'
    );
    const typedCall = jest.fn().mockRejectedValueOnce(firmwareError);
    const data = buildSpotTermsData('short terms');
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: {},
    });

    await expect(method.run()).rejects.toBe(firmwareError);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['user cancel', ERRORS.TypedError(HardwareErrorCode.ActionCancelled, 'Action cancelled')],
    ['PIN cancelled', ERRORS.TypedError(HardwareErrorCode.PinCancelled, 'PIN cancelled')],
    ['PIN invalid', ERRORS.TypedError(HardwareErrorCode.PinInvalid, 'PIN invalid')],
    ['device disconnect', ERRORS.TypedError(HardwareErrorCode.DeviceNotFound, 'Device not found')],
  ])('does not fall back on Pro %s', async (_label, hardwareError) => {
    const typedCall = jest.fn().mockRejectedValueOnce(hardwareError);
    const data = buildSpotTermsData('short terms');
    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall,
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    await expect(method.run()).rejects.toBe(hardwareError);
    expect(typedCall).toHaveBeenCalledTimes(1);
  });

  it('does not change routing or fallback for non-Pro devices (Touch, Pro2)', async () => {
    const firmwareError = ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'Invalid length, bigger than 1536'
    );
    const data = buildSpotTermsData('a'.repeat(2000));

    for (const deviceType of [EDeviceType.Touch, EDeviceType.Pro2]) {
      const typedCall = jest.fn().mockRejectedValueOnce(firmwareError);
      const method = createRunnableMethod({
        data,
        deviceType,
        typedCall,
        firmwareVersion: '4.4.0',
        hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
      });

      await expect(method.run()).rejects.toBe(firmwareError);
      expect(typedCall).toHaveBeenCalledTimes(1);
      expect(typedCall.mock.calls[0][0]).toBe('EthereumSignTypedDataOneKey');
    }
  });

  it('terminates safely on cyclic struct objects', () => {
    const cyclicMessage: Record<string, unknown> = { text: 'ok' };
    cyclicMessage.next = cyclicMessage;
    const data = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }],
        Node: [
          { name: 'text', type: 'string' },
          { name: 'next', type: 'Node' },
        ],
      },
      primaryType: 'Node',
      domain: { name: 'OneKey' },
      message: cyclicMessage,
    } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const method = createRunnableMethod({
      data,
      deviceType: EDeviceType.Pro,
      typedCall: jest.fn(),
      firmwareVersion: '4.4.0',
      hashes: { domainHash: DOMAIN_HASH, messageHash: MESSAGE_HASH },
    });

    expect(method.hasProOversizedValue(data)).toBe(false);
  });
});
