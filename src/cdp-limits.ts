export const MAX_CDP_MESSAGE_BYTES = 32 * 1024 * 1024;
export const MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
const MAX_STRUCTURED_BYTES = 8 * 1024 * 1024;

interface Command {
  method?: string;
  sessionId?: string;
}

export function oversizedReply(
  data: Buffer,
  commands: ReadonlyMap<number, Command>,
): Record<string, unknown> | undefined {
  if (data.byteLength <= MAX_STRUCTURED_BYTES) return undefined;
  // Chrome serializes the command id before its result. Never parse an oversized unknown envelope.
  const match = /^\s*\{\s*"id"\s*:\s*(-?\d+)\s*,/.exec(data.toString('ascii', 0, 128));
  const id = Number(match?.[1]);
  const command = commands.get(id);
  if (!command) throw new Error('CDP message exceeds the size limit');
  switch (command.method ?? '') {
    case 'Network.getResponseBody':
    case 'Network.streamResourceContent':
    case 'Page.printToPDF':
      return undefined;
    case 'Page.captureScreenshot':
      if (data.byteLength <= 4 * Math.ceil(MAX_SCREENSHOT_BYTES / 3) + 1024) return undefined;
  }
  return {
    id,
    sessionId: command.sessionId,
    error: { code: -32000, message: 'CDP response exceeds the capture size limit' },
  };
}
