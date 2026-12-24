import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType } from '@onekeyfe/hd-transport';

import { getRemainingProtocolV2TimeoutMs } from '../../api/helpers/protocolV2TimeoutBudget';
import { LoggerNames, getLogger } from '../../utils';
import { isProtocolV2UiEnabled, resolveProtocolV2UiInteraction } from './uiInteraction';
import { refreshProtocolV2DeviceStatus } from './walletSession';

import type { BaseMethod } from '../../api/BaseMethod';
import type { Device } from '../../device/Device';
import type { HardwareUiInteractionMeta } from '../../events';
import type { ProtocolV2UiInteractionCoordinator } from './uiInteraction';

const Log = getLogger(LoggerNames.Core);

export type ProtocolV2UnlockContext = {
  preflightCompleted: boolean;
  preflightStatusRefreshed?: boolean;
  preflightMainPinSelected?: boolean;
};

export const createProtocolV2UnlockContext = (): ProtocolV2UnlockContext => ({
  preflightCompleted: false,
  preflightStatusRefreshed: false,
  preflightMainPinSelected: false,
});

type RunnableMethod = Pick<
  BaseMethod,
  | 'run'
  | 'unlockPolicy'
  | 'useDevicePassphraseState'
  | 'protocolV2UiInteraction'
  | 'protocolV2UiMode'
  | 'protocolV2PreUnlockPinType'
  | 'protocolV2PreflightBeforeUnlock'
  | 'protocolV2DeadlineAt'
  | 'params'
  | 'payload'
> & {
  name?: string;
  protocolV2UnlockContext?: ProtocolV2UnlockContext;
};

type UiInteractionCoordinator = Pick<
  ProtocolV2UiInteractionCoordinator,
  'enterMethodInteraction' | 'enterUnlockInteraction'
>;

type RunMethodWithUnlockPolicyOptions<T> = {
  context?: ProtocolV2UnlockContext;
  uiCoordinator?: UiInteractionCoordinator;
  afterStatusBeforeUnlock?: () => void | Promise<void>;
  prepare?: () => Promise<void>;
  run?: () => Promise<T>;
};

const resolvePreUnlockPinType = (method: RunnableMethod) => {
  if (method.protocolV2PreUnlockPinType !== undefined) {
    return method.protocolV2PreUnlockPinType;
  }
  const targetsKnownHiddenWallet =
    method.useDevicePassphraseState &&
    method.payload?.useEmptyPassphrase !== true &&
    typeof method.payload?.passphraseState === 'string' &&
    method.payload.passphraseState.length > 0;

  // A hidden-wallet call may be unlocked by either its Attach PIN or the main
  // PIN followed by passphrase selection. Wallet-session verification still
  // rejects a different hidden wallet after the device is unlocked.
  return targetsKnownHiddenWallet ? DeviceSessionPinType.Any : DeviceSessionPinType.Main;
};

export async function runMethodWithUnlockPolicy<T = unknown>(
  method: RunnableMethod,
  device: Device,
  options: RunMethodWithUnlockPolicyOptions<T> = {}
): Promise<T> {
  const {
    context = createProtocolV2UnlockContext(),
    uiCoordinator,
    afterStatusBeforeUnlock,
    prepare,
    run: configuredRun,
  } = options;
  const run = configuredRun ?? (() => method.run() as Promise<T>);
  method.protocolV2UnlockContext = context;

  const shouldEmitUi = isProtocolV2UiEnabled(method);
  const shouldCoordinateUi = shouldEmitUi && uiCoordinator !== undefined;
  const requiresPreUnlock =
    device.isProtocolV2() &&
    (method.useDevicePassphraseState || method.unlockPolicy === 'unlock-before-run') &&
    device.state?.status.initialized !== false &&
    !device.isBootloader?.() &&
    !device.isRomloader?.();

  if (requiresPreUnlock && !context.preflightCompleted) {
    const getPreflightTimeoutMs = () =>
      method.protocolV2DeadlineAt !== undefined
        ? getRemainingProtocolV2TimeoutMs(method.protocolV2DeadlineAt)
        : undefined;
    const statusTimeoutMs = getPreflightTimeoutMs();
    const status = await refreshProtocolV2DeviceStatus(
      device,
      statusTimeoutMs !== undefined
        ? {
            timeoutMs: statusTimeoutMs,
            ...(method.protocolV2DeadlineAt !== undefined
              ? { deadlineAt: method.protocolV2DeadlineAt }
              : {}),
          }
        : undefined
    );
    if (typeof status?.unlocked !== 'boolean') {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        'Protocol V2 DeviceStatus did not report an explicit unlock state.'
      );
    }

    await afterStatusBeforeUnlock?.();
    await method.protocolV2PreflightBeforeUnlock?.();

    if (!status.unlocked) {
      const preUnlockPinType = resolvePreUnlockPinType(method);
      const unlockInteraction: HardwareUiInteractionMeta | undefined = shouldCoordinateUi
        ? uiCoordinator.enterUnlockInteraction(method.name)
        : undefined;
      const unlockTimeoutMs = getPreflightTimeoutMs();
      const unlockBudgetOptions =
        unlockTimeoutMs !== undefined
          ? {
              timeoutMs: unlockTimeoutMs,
              ...(method.protocolV2DeadlineAt !== undefined
                ? { deadlineAt: method.protocolV2DeadlineAt }
                : {}),
            }
          : {};
      const unlockOptions = shouldCoordinateUi
        ? {
            emitUiEvent: false,
            interaction: unlockInteraction,
            ...unlockBudgetOptions,
          }
        : {
            source: 'unlock-coordinator' as const,
            reason: 'device-locked' as const,
            deviceOnly: true as const,
            method: method.name,
            ...unlockBudgetOptions,
          };
      const unlockedStatus = await device.unlockDevice(preUnlockPinType, unlockOptions);
      if (unlockedStatus?.unlocked !== true) {
        throw ERRORS.TypedError(
          HardwareErrorCode.RuntimeError,
          'Protocol V2 device remained locked after the unlock flow.'
        );
      }
      context.preflightMainPinSelected = preUnlockPinType === DeviceSessionPinType.Main;
      Log.debug('Protocol V2 pre-unlock completed', { method: method.name });
    }

    context.preflightStatusRefreshed = true;
    context.preflightCompleted = true;
  }

  await prepare?.();

  if (shouldCoordinateUi) {
    uiCoordinator.enterMethodInteraction(resolveProtocolV2UiInteraction(method));
  }

  return run();
}
