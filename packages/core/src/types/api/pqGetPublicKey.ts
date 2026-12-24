import type { CommonParams, Response } from '../params';

export type PQGetPublicKeyParams = {
  keepSession?: boolean;
};

export type PQPublicKeyResult = {
  sessionId: string;
  publicKey: string;
  algorithm: 'leanSPHINCS:160-v1';
};

export declare function pqGetPublicKey(
  connectId: string,
  deviceId: string,
  params?: CommonParams & PQGetPublicKeyParams
): Response<PQPublicKeyResult>;
