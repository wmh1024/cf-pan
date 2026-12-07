import { digest, sha1Hex } from "@cf-pan/sdk";

/**
 * Xunlei/PikPak GCID: SHA-1 over the concatenated SHA-1 digests of fixed-size blocks.
 * Block size starts at 256 KiB and doubles (up to 2 MiB) while there are more than 512 blocks.
 */
export async function gcid(data: Uint8Array): Promise<string> {
  const size = data.byteLength;
  let block = 0x40000;
  while (size / block > 0x200 && block < 0x200000) block <<= 1;
  const digests = new Uint8Array(Math.ceil(size / block) * 20);
  for (let off = 0, i = 0; off < size; off += block, i++) {
    digests.set(await digest("SHA-1", data.subarray(off, off + block)), i * 20);
  }
  return sha1Hex(digests);
}
