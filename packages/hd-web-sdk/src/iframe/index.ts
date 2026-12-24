import HttpTransport from '@onekeyfe/hd-transport-http';
import EmulatorTransport from '@onekeyfe/hd-transport-emulator';
import { WebUsbTransport } from '@onekeyfe/hd-transport-web-device';
import {
  CORE_EVENT,
  DataManager,
  IFRAME,
  LoggerNames,
  createErrorMessage,
  createIFrameMessage,
  getLogBlockLabel,
  getLogger,
  getSafeLogPayload,
  initCore,
  parseConnectSettings,
  parseMessage,
  switchTransport,
} from '@onekeyfe/hd-core';
import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { getOrigin } from '../utils/urlUtils';
import { createJsBridge, sendMessage } from '../utils/bridgeUtils';
import JSBridgeConfig from './bridge-config';
import { isExtensionWhitelisted, isOriginWhitelisted } from '..';

import type { ConnectSettings, Core, IFrameInit, PostMessageEvent } from '@onekeyfe/hd-core';

let _core: Core | undefined;
const Log = getLogger(LoggerNames.Iframe);

const getTransport = (env: ConnectSettings['env']) => {
  if (env === 'webusb' || env === 'desktop-webusb') return WebUsbTransport;
  if (env === 'emulator') return EmulatorTransport;
  return HttpTransport;
};

const handleMessage = (event: PostMessageEvent) => {
  if (event.source === window || !event.data) return;

  // is message from popup or extension
  const whitelist = isOriginWhitelisted(event.origin) || isExtensionWhitelisted(event.origin);
  const isTrustedDomain = event.origin === window.location.origin || !!whitelist;

  // ignore messages from domain other then parent.window or popup.window or chrome extension
  const eventOrigin = getOrigin(event.origin);

  if (
    !isTrustedDomain &&
    eventOrigin !== DataManager.getSettings('origin') &&
    eventOrigin !== getOrigin(document.referrer)
  ) {
    return;
  }

  const message = parseMessage(event);

  if (message.type === IFRAME.INIT) {
    init(message.payload ?? {});
  }
};

export async function init(payload: IFrameInit['payload']) {
  if (DataManager.getSettings('origin')) return;

  const settings = parseConnectSettings({
    ...(payload.settings ?? {}),
    isFrame: true,
  });
  settings.isFrame = true;
  // set origin manually
  settings.origin = !origin || origin === 'null' ? payload.settings.origin : origin;

  Log.enabled = !!settings.debug;

  try {
    const Transport = getTransport(settings.env);
    _core = await initCore(settings, Transport);
    _core?.on(CORE_EVENT, messages => sendMessage(messages, false));
  } catch (error) {
    return createErrorMessage(error);
  }

  createJsBridge({
    isHost: false,
    remoteFrame: window.parent,
    remoteFrameName: JSBridgeConfig.hostName,
    selfFrameName: JSBridgeConfig.iframeName,
    channel: JSBridgeConfig.channel,
    targetOrigin: getOrigin(settings.parentOrigin as string),
    receiveHandler: async messageEvent => {
      const message = parseMessage(messageEvent);
      if (message.type === IFRAME.CALL) {
        const method = message.payload?.method;
        if (method === 'deviceTotpImport' || method === 'deviceTotpExport') {
          return createErrorMessage(
            ERRORS.TypedError(
              HardwareErrorCode.DeviceNotSupportMethod,
              `Method [${method}] is not supported over the hosted iframe SDK.`
            )
          );
        }
      }
      const blockLog = getLogBlockLabel(message);
      if (blockLog) {
        Log.debug('Frame Bridge Receive message: ', blockLog);
      } else {
        Log.debug('Frame Bridge Receive message: ', getSafeLogPayload(message));
      }

      if (message.event === IFRAME.SWITCH_TRANSPORT) {
        Log.debug('switchCoreTransport', message.payload.env);
        await switchCoreTransport(message.payload.env);
        return { success: true, payload: {} };
      }

      const response = await _core?.handleMessage(message);
      if (blockLog) {
        Log.debug('Frame Bridge response message: ', blockLog);
      } else {
        Log.debug('Frame Bridge response message: ', message);
      }
      return response;
    },
  });

  await sendMessage(createIFrameMessage(IFRAME.INIT_BRIDGE, {}), false);
}

export const switchCoreTransport = async (env: ConnectSettings['env']) => {
  if (_core) {
    const Transport = getTransport(env);
    await switchTransport({
      env,
      Transport,
    });
  }
};

window.addEventListener('message', handleMessage, false);
