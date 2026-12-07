/** CRC-32 (IEEE 802.3, the same polynomial as Go's `crc32.NewIEEE`). */
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, prev = 0): number {
  let c = ~prev >>> 0;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** Big-endian hex, as `hex.EncodeToString(crc32Hash.Sum(nil))` produces. */
export const crc32Hex = (data: Uint8Array) => crc32(data).toString(16).padStart(8, "0");
