import { getEIP712Hashes } from '../src/api/evm/eip712Hash';

import type { EthereumSignTypedDataMessage, EthereumSignTypedDataTypes } from '../src/types';

// Large "Extended spot terms"-like payload (multi-KB string and bytes, signed ints,
// uint64 max, struct arrays, nested fixed arrays). Expected MetaMask V4 hashes were
// cross-checked against ethers@6.14.1 TypedDataEncoder.hashDomain / .hash.
const extendedLikePayload = {
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
    Leg: [
      { name: 'market', type: 'string' },
      { name: 'qty', type: 'int256' },
      { name: 'price', type: 'uint64' },
      { name: 'flag', type: 'bool' },
      { name: 'memo', type: 'bytes' },
      { name: 'tag', type: 'bytes4' },
    ],
    Terms: [
      { name: 'terms', type: 'string' },
      { name: 'legs', type: 'Leg[]' },
      { name: 'ids', type: 'uint256[]' },
      { name: 'matrix', type: 'uint8[2][]' },
      { name: 'owner', type: 'address' },
      { name: 'salt', type: 'bytes32' },
    ],
  },
  primaryType: 'Terms',
  domain: {
    name: 'Extended',
    version: '1',
    chainId: '0x1',
    verifyingContract: '0x1111111111111111111111111111111111111111',
  },
  message: {
    terms: '现货条款 '.repeat(800) + 'x'.repeat(3000),
    legs: [
      {
        market: 'BTC-USD',
        qty: '-12345678901234567890',
        price: '18446744073709551615',
        flag: true,
        memo: `0x${'ab'.repeat(2000)}`,
        tag: '0xdeadbeef',
      },
      { market: 'ETH-USD', qty: 5, price: 0, flag: false, memo: '0x', tag: '0x00000001' },
    ],
    ids: ['1', '0xff', 1000],
    matrix: [
      [1, 2],
      [3, 4],
    ],
    owner: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826',
    salt: `0x${'12'.repeat(32)}`,
  },
} as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

describe('getEIP712Hashes — large payload fixture', () => {
  it('matches ethers TypedDataEncoder (MetaMask V4 semantics)', () => {
    expect(getEIP712Hashes(extendedLikePayload, true)).toEqual({
      domainHash: '0x23ef509150f4888ed437f1c597a38fb861222102de9e6eaef14c347e2c926176',
      messageHash: '0xd4131c91b1153aa2ce4b3d6a1972baa767282bac5d6125aa3a805e7feaceeb48',
    });
  });

  it('only changes the message hash for strict (non-V4) struct-array encoding', () => {
    const strict = getEIP712Hashes(extendedLikePayload, false);
    expect(strict.domainHash).toBe(
      '0x23ef509150f4888ed437f1c597a38fb861222102de9e6eaef14c347e2c926176'
    );
    expect(strict.messageHash).not.toBe(
      '0xd4131c91b1153aa2ce4b3d6a1972baa767282bac5d6125aa3a805e7feaceeb48'
    );
  });
});

const bytes4Payload = (tag: string): EthereumSignTypedDataMessage<EthereumSignTypedDataTypes> =>
  ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }],
      Tag: [{ name: 'tag', type: 'bytes4' }],
    },
    primaryType: 'Tag',
    domain: { name: 'x' },
    message: { tag },
  } as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>);

describe('getEIP712Hashes — fixed-width bytesN', () => {
  it('rejects a bytesN value shorter than N', () => {
    expect(() => getEIP712Hashes(bytes4Payload('0xdeadbe'))).toThrow('must be 4 bytes');
  });

  it('rejects a bytesN value longer than N', () => {
    expect(() => getEIP712Hashes(bytes4Payload('0xdeadbeef00'))).toThrow('must be 4 bytes');
  });

  it('hashes an exact-length bytesN value', () => {
    const hashes = getEIP712Hashes(bytes4Payload('0xdeadbeef'));
    expect(hashes.domainHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hashes.messageHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('accepts uppercase 0X hex prefixes for integer fields', () => {
    const payload = {
      types: {
        EIP712Domain: [{ name: 'chainId', type: 'uint256' }],
        Value: [{ name: 'amount', type: 'uint256' }],
      },
      primaryType: 'Value',
      domain: { chainId: '0X1' },
      message: { amount: '0X10' },
    } as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

    const upper = getEIP712Hashes(payload);
    const lower = getEIP712Hashes({
      ...payload,
      domain: { chainId: '0x1' },
      message: { amount: '0x10' },
    } as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>);
    expect(upper).toEqual(lower);
  });
});

describe('getEIP712Hashes — MetaMask V4 nullable structs', () => {
  const nullableStructPayload = {
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }],
      Attachment: [{ name: 'note', type: 'string' }],
      Order: [
        { name: 'terms', type: 'string' },
        { name: 'attachment', type: 'Attachment' },
        { name: 'extras', type: 'Attachment[]' },
      ],
    },
    primaryType: 'Order',
    domain: { name: 'OneKey' },
    message: {
      terms: 'a'.repeat(1600),
      attachment: null,
      extras: [null, { note: 'ok' }],
    },
  } as unknown as EthereumSignTypedDataMessage<EthereumSignTypedDataTypes>;

  it('encodes null structs as 32 zero bytes in MetaMask V4 mode (matches eth-sig-util)', () => {
    expect(getEIP712Hashes(nullableStructPayload, true)).toEqual({
      domainHash: '0x371d0f0ec5553b2bfa9c79b002b78575952077b94db9597b9a00ebfd0b41cbc9',
      messageHash: '0x9335bafb36912ae695b60d7c3070151aae0af7d013a8a094d65b9e7a39decbac',
    });
  });

  it('still rejects null structs when metamaskV4Compat is false', () => {
    expect(() => getEIP712Hashes(nullableStructPayload, false)).toThrow(
      'attachment is missing from the EIP-712 message'
    );
  });
});
