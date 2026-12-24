import { UI_REQUEST } from '../../constants/ui-request';
import { BaseMethod } from '../BaseMethod';
import { validateParams } from '../helpers/paramsValidator';
import {
  PQ_DIGEST_TIMEOUT_MS,
  PQ_KIND_PUBLIC_KEY,
  PQ_PUBLIC_KEY_BYTES,
  assertPQUsbTransport,
  receivePQChunkedResult,
} from '../evm/pqUtils';

import type { DeviceFirmwareRange } from '../../types';
import type { PQPublicKeyResult } from '../../types/api/pqGetPublicKey';
import type { PQGetPublicKeyOneKey } from '@onekeyfe/hd-transport';

export default class PQGetPublicKey extends BaseMethod<PQGetPublicKeyOneKey> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.strictCheckDeviceSupport = true;

    validateParams(this.payload, [{ name: 'keepSession', type: 'boolean' }]);

    this.params = {};
  }

  getVersionRange(): DeviceFirmwareRange {
    return {
      model_pro2: {
        min: '0.0.0',
      },
    };
  }

  async run(): Promise<PQPublicKeyResult> {
    assertPQUsbTransport(this.device);

    const commands = this.device.getCommands();
    const typedCall = commands.typedCall.bind(commands);

    try {
      const result = await receivePQChunkedResult({
        typedCall,
        initialType: 'PQGetPublicKeyOneKey',
        initialMessage: { ...this.params },
        expectedKind: PQ_KIND_PUBLIC_KEY,
        expectedTotal: PQ_PUBLIC_KEY_BYTES,
        timeoutMs: PQ_DIGEST_TIMEOUT_MS,
      });

      if (this.payload.keepSession !== false) {
        this.device.keepSession = true;
      }

      return {
        sessionId: result.sessionId,
        publicKey: result.dataHex,
        algorithm: result.algorithm,
      };
    } catch (error) {
      this.device.keepSession = false;
      throw error;
    }
  }
}
