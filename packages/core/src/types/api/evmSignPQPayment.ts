import type { CommonParams, Response } from '../params';

/** Sepolia test allowance only. The firmware signs a digest using an ephemeral key. */
export type EVMSignPQPaymentParams = {
  chainId: 11155111;
  verifyingContract: string;
  asset: string;
  recipient: string;
  amount: string;
  deadline: number;
};

export type EVMSignedPQPayment = {
  publicKey: string;
  digest: string;
  signature: string;
  algorithm: 'leanSPHINCS:160-v1';
};

export declare function evmSignPQPayment(
  connectId: string,
  deviceId: string,
  params: CommonParams & EVMSignPQPaymentParams
): Response<EVMSignedPQPayment>;
