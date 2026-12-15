export const MAX_CDP_MESSAGE_BYTES = 128 * 1024 * 1024;
export const MAX_SCREENSHOT_BYTES = 32 * 1024 * 1024;
const MAX_STRUCTURED_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;

interface Command {
  method?: string;
  sessionId?: string;
}

// Drop only oversized diagnostics. Control events must still reach the session.
export function checkCdpMessage(
  data: Buffer,
  commands: ReadonlyMap<number, Command>,
): Record<string, unknown> | null | undefined {
  if (data.byteLength <= MAX_STRUCTURED_BYTES) return undefined;
  const prefix = data.toString('utf8', 0, 256);
  const match = /^\s*\{\s*"id"\s*:\s*(-?\d+)\s*,/.exec(prefix);
  if (!match) {
    if (/^\s*\{\s*"method"\s*:\s*"(Runtime\.consoleAPICalled|Log\.entryAdded|Runtime\.exceptionThrown)"/.test(prefix))
      return null;
    return undefined;
  }
  const id = Number(match[1]);
  const command = commands.get(id);
  if (!command) return null;
  switch (command.method ?? '') {
    case 'Accessibility.getFullAXTree':
    case 'Accessibility.queryAXTree':
    case 'Accessibility.getPartialAXTree':
    case 'DOM.getDocument':
    case 'Runtime.evaluate':
    case 'Runtime.callFunctionOn':
      if (data.byteLength <= MAX_CAPTURE_BYTES) return undefined;
      break;
    case 'Network.getResponseBody':
    case 'Network.streamResourceContent':
    case 'Page.printToPDF':
      if (data.byteLength <= 32 * 1024 * 1024) return undefined;
      break;
    case 'Page.captureScreenshot':
      if (data.byteLength <= 4 * Math.ceil(MAX_SCREENSHOT_BYTES / 3) + 1024) return undefined;
  }
  return {
    id,
    sessionId: command.sessionId,
    error: { code: -32000, message: 'CDP response exceeds the capture size limit' },
  };
}
