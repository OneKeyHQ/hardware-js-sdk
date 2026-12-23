import type { CommonParams, Response } from '../params';

export type EVMPQCreateSessionParams = {
  path?: string | number[];
  expectedAddress: string;
  chainId?: number | string;
  account: string;
  token: string;
};

export type EVMPQSession = {
  sessionId: string;
  publicKey: string;
  owner: string;
  algorithm: 'leanSPHINCS:160-v1';
};

export declare function evmPQCreateSession(
  connectId: string,
  deviceId: string,
  params: CommonParams & EVMPQCreateSessionParams
): Response<EVMPQSession>;
