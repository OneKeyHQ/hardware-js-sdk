import { Buffer } from 'buffer';
import { sha512_256 as sha512256 } from '@noble/hashes/sha512';
import { base32 } from '@scure/base';

import { hex, readDevice } from './common';

import type { ManualSigningCall } from './common';

type RawSample = { path: string; rawTx: string };

export async function prepareNear(call: ManualSigningCall, sample: RawSample) {
  const { path } = sample;
  const raw = hex(sample.rawTx);
  // Borsh implicit account string followed by the Ed25519 enum tag and key.
  if (
    raw.length < 101 ||
    raw.readUInt32LE(0) !== 64 ||
    raw[68] !== 0 ||
    raw.toString('utf8', 4, 68) !== raw.toString('hex', 69, 101)
  ) {
    throw new Error('Expected a NEAR implicit account transfer.');
  }
  const key = hex(
    (await readDevice(call, 'nearGetAddress', { path, showOnOneKey: false })).address,
    32
  );
  raw.write(key.toString('hex'), 4, 'utf8');
  key.copy(raw, 69);
  return { path, rawTx: raw.toString('hex') };
}

async function algoKey(call: ManualSigningCall, path: string) {
  const { address } = await readDevice(call, 'algoGetAddress', { path, showOnOneKey: false });
  if (typeof address !== 'string' || !/^[A-Z2-7]{58}$/.test(address))
    throw new Error('Invalid Algorand address.');
  const bytes = Buffer.from(base32.decode(`${address}======`));
  const key = bytes.subarray(0, 32);
  if (!bytes.subarray(32).equals(Buffer.from(sha512256(key)).subarray(28)))
    throw new Error('Invalid Algorand checksum.');
  return key;
}

export async function prepareAlgo(call: ManualSigningCall, sample: RawSample, rekey = false) {
  const { path } = sample;
  const raw = hex(sample.rawTx);
  // Only the fixed TX-prefixed, nine-field canonical MessagePack payment preset.
  const sender = raw.length - 32 - 9;
  if (
    raw.toString('hex', 0, 3) !== '545889' ||
    raw.toString('hex', sender - 6, sender) !== 'a3736e64c420' ||
    raw.toString('hex', sender + 32) !== 'a474797065a3706179' ||
    raw.toString('hex', sender - 44, sender - 38) !== 'a3726376c420'
  )
    throw new Error('Expected an Algorand payment.');
  const key = await algoKey(call, path);
  key.copy(raw, sender);
  if (!rekey) return { path, rawTx: raw.toString('hex') };
  const controller = await algoKey(call, "m/44'/283'/1'/0'/0'");
  if (controller.equals(key)) throw new Error('Rekey requires a distinct account.');
  raw[2] = 0x8a;
  // Insert rekey between rcv and snd to maintain canonical key ordering.
  const tx = Buffer.concat([
    raw.subarray(0, sender - 6),
    Buffer.from('a572656b6579c420', 'hex'),
    controller,
    raw.subarray(sender - 6),
  ]);
  return { path, rawTx: tx.toString('hex') };
}

type AuthorizationSample = {
  path: string;
  transaction: { chainId: number; authorizationList: unknown[] };
};

export async function prepare7702(call: ManualSigningCall, sample: AuthorizationSample) {
  const { path, transaction } = sample;
  const { address } = await readDevice(call, 'evmGetAddress', {
    path,
    chainId: transaction.chainId,
    showOnOneKey: false,
  });
  if (
    typeof address !== 'string' ||
    !/^0x[0-9a-f]{40}$/i.test(address) ||
    /^0x0{40}$/i.test(address)
  )
    throw new Error('Invalid EVM sender.');
  return { path, transaction: { ...transaction, to: address } };
}
