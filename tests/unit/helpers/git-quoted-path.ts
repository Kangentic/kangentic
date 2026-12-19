/** The C quoting git uses when `core.quotePath` is on: high bytes as three octal digits. */
export function gitQuotedPath(filePath: string): string {
  const bytes = Buffer.from(filePath, 'utf8');
  let encoded = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (byte === 0x5c || byte === 0x22) encoded += `\\${String.fromCharCode(byte)}`;
    else if (byte >= 0x20 && byte < 0x7f) encoded += String.fromCharCode(byte);
    else encoded += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `"${encoded}"`;
}
