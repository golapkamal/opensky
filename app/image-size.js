// Read the pixel size from the header of an inline JPEG or PNG screenshot.
function imageSize(url) {
  const match = /^data:image\/(jpeg|png);base64,/.exec(url ?? "");
  if (!match) return null;
  const data = Buffer.from(url.slice(match[0].length), "base64");
  const size = (width, height) => (width && height ? { width, height } : null);
  if (match[1] === "png")
    return data.length >= 24 && data.readUInt32BE(0) === 0x89504e47
      ? size(data.readUInt32BE(16), data.readUInt32BE(20))
      : null;
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 <= data.length;) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    // SOF0 to SOF15, except the Huffman, JPEG and arithmetic table markers.
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    )
      return size(data.readUInt16BE(at + 7), data.readUInt16BE(at + 5));
    at += 2 + data.readUInt16BE(at + 2);
  }
  return null;
}
module.exports = { imageSize };
