import fs from 'node:fs';

const CHUNK = 1 << 20;
const NEWLINE = 0x0a;

/**
 * Reads the file from byte `fromOffset` and calls `onLine` for each complete
 * line. A trailing partial line is not processed; the returned offset is the end
 * of the last complete line, so the next read picks that line up from its start.
 */
export async function readNewLines(
  file: string,
  fromOffset: number,
  onLine: (line: string) => void,
): Promise<number> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let position = fromOffset;
    let consumed = fromOffset;

    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (bytesRead === 0) break;
      position += bytesRead;

      let start = 0;
      for (;;) {
        const end = buffer.indexOf(NEWLINE, start);
        if (end === -1 || end >= bytesRead) break;
        const piece = buffer.subarray(start, end);
        const raw = pending.length ? Buffer.concat([...pending, piece]) : piece;
        const line = raw.toString('utf8');
        pending = [];
        // The offset is computed from the raw byte length; decoding broken UTF-8 can change the length.
        consumed += raw.length + 1;
        if (line) onLine(line);
        start = end + 1;
      }
      // `buffer` is overwritten on the next read, so the leftover piece is copied.
      if (start < bytesRead) pending.push(Buffer.from(buffer.subarray(start, bytesRead)));
    }
    return consumed;
  } finally {
    await handle.close();
  }
}
