import type { CommonParams, Response } from '../params';

export type EVMPQSignTransferParams = {
  path?: string | number[];
  expectedAddress: string;
  chainId?: number;
  account: string;
  token: string;
  sessionId: string;
  recipient?: string;
  amount?: number;
  accountNonce?: number;
  nonce: number;
  gasLimit?: number;
  maxGasFee?: number;
  maxPriorityFee?: number;
};

export type EVMPQSignedTransfer = {
  sessionId: string;
  owner: string;
  algorithm: 'leanSPHINCS:160-v1';
  pqSignature: string;
  unsignedHash: string;
  r: string;
  s: string;
  yParity: number;
};

export declare function evmPQSignTransfer(
  connectId: string,
  deviceId: string,
  params: CommonParams & EVMPQSignTransferParams
): Response<EVMPQSignedTransfer>;
