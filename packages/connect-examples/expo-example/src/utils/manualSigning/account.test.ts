import { Buffer } from 'buffer';
import { expect, test } from '@jest/globals';
import { sha512_256 as sha512256 } from '@noble/hashes/sha512';
import { base32 } from '@scure/base';

import near from '../../data/near';
import algo from '../../data/algo';
import ethereum from '../../data/ethereum';
import { baseParams } from '../../testTools/securityCheckTest/blindSignature/baseParams';
import { prepareAlgo, prepareNear } from './account';
import { hex } from './common';

import type { ManualSigningCall } from './common';

function signingPresets(api: typeof near, method: string) {
  const presets = api.find(entry => entry.method === method)?.presupposes;
  if (!presets) throw new Error('Missing signing presets.');
  return presets;
}

function prepare(preset: ReturnType<typeof signingPresets>[number], call: ManualSigningCall) {
  if (!preset.prepareSample) throw new Error('Missing sample generator.');
  return preset.prepareSample(call);
}

function wallet(address: string): ManualSigningCall {
  return () => Promise.resolve({ success: true, payload: { address } });
}

test('NEAR rebinds both implicit signer fields on each run and preserves transfer details', async () => {
  const preset = signingPresets(near, 'nearSignTransaction')[0];
  for (const address of ['11'.repeat(32), '22'.repeat(32)]) {
    const tx = hex((await prepare(preset, wallet(address))).rawTx);
    expect(tx.toString('utf8', 4, 68) === address).toBe(true);
    expect(tx.toString('hex', 69, 101) === address).toBe(true);
    expect(tx.subarray(101).equals(hex(preset.value.rawTx).subarray(101))).toBe(true);
    await prepareNear(wallet(address), baseParams.nearSignTransaction);
  }
  await expect(prepare(preset, () => Promise.resolve({ success: false }))).rejects.toThrow();
  await expect(prepare(preset, wallet('invalid'))).rejects.toThrow();
});

test('all five EIP-7702 presets preserve the authorization target including revocation', async () => {
  const presets = signingPresets(ethereum, 'evmSignTransaction').filter(p =>
    p.title.startsWith('EIP-7702')
  );
  expect(presets).toHaveLength(5);
  for (const preset of presets) {
    const address = `0x${'12'.repeat(20)}`;
    const original = JSON.stringify(preset.value);
    const result = await prepare(preset, wallet(address));
    expect(
      JSON.stringify(result.transaction) ===
        JSON.stringify({ ...preset.value.transaction, to: address })
    ).toBe(true);
    expect(JSON.stringify(preset.value) === original).toBe(true);
    await expect(prepare(preset, wallet(''))).rejects.toThrow();
  }
});

function algoAddress(key: Buffer) {
  return base32.encode(Buffer.concat([key, sha512256(key).slice(-4)])).replace(/=+$/, '');
}

test('Algorand validates addresses and inserts rekey in canonical order', async () => {
  const sender = Buffer.alloc(32, 1);
  const controller = Buffer.alloc(32, 2);
  const call: ManualSigningCall = (method, params) =>
    wallet(algoAddress(params.path === "m/44'/283'/1'/0'/0'" ? controller : sender))(
      method,
      params
    );
  const presets = signingPresets(algo, 'algoSignTransaction');
  const normal = hex((await prepare(presets[0], call)).rawTx);
  const rekey = hex((await prepare(presets[1], call)).rawTx);
  expect(normal[2]).toBe(0x89);
  expect(rekey[2]).toBe(0x8a);
  expect(rekey.subarray(-41, -9).equals(sender)).toBe(true);
  expect(rekey.subarray(-79, -47).equals(controller)).toBe(true);
  expect(rekey.subarray(3, -87).equals(normal.subarray(3, -47))).toBe(true);
  await prepareAlgo(call, baseParams.algoSignTransaction);
  await expect(prepare(presets[1], wallet('A'.repeat(58)))).rejects.toThrow('checksum');
});
