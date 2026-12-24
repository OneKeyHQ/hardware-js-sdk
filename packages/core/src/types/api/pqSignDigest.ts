import type { CommonParams, Response } from '../params';

export type PQSignDigestParams = {
  sessionId: string;
  digest: string;
  keepSession?: boolean;
};

export type PQSignDigestResult = {
  sessionId: string;
  signature: string;
  algorithm: 'leanSPHINCS:160-v1';
};

export declare function pqSignDigest(
  connectId: string,
  deviceId: string,
  params: CommonParams & PQSignDigestParams
): Response<PQSignDigestResult>;
