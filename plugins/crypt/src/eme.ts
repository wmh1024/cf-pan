/**
 * EME (ECB-Mix-ECB) wide-block encryption, a port of github.com/rfjakob/eme as used by
 * rclone to encrypt file names deterministically.
 */
import type { AES } from "./aes";

function multByTwo(out: Uint8Array, input: Uint8Array) {
  const tmp = new Uint8Array(16);
  tmp[0] = (2 * input[0]) & 0xff;
  if (input[15] >> 7) tmp[0] ^= 135;
  for (let j = 1; j < 16; j++) tmp[j] = ((2 * input[j]) & 0xff) + (input[j - 1] >> 7);
  out.set(tmp);
}

function xorBlocks(out: Uint8Array, a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < out.length; i++) out[i] = a[i] ^ b[i];
}

export function emeTransform(bc: AES, tweak: Uint8Array, input: Uint8Array, encrypt: boolean): Uint8Array {
  if (tweak.length !== 16) throw new Error("EME tweak must be 16 bytes");
  if (input.length % 16 !== 0) throw new Error("EME data must be a multiple of 16 bytes");
  const m = input.length / 16;
  if (m === 0 || m > 128) throw new Error("EME operates on 1 to 128 blocks");
  const aes = (dst: Uint8Array, src: Uint8Array) => (encrypt ? bc.encrypt(dst, src) : bc.decrypt(dst, src));
  const blk = (buf: Uint8Array, j: number) => buf.subarray(j * 16, (j + 1) * 16);

  const C = new Uint8Array(input.length);

  // L table: L_i = 2^(i+1) * AESenc(K, 0)
  const LTable: Uint8Array[] = [];
  const Li = new Uint8Array(16);
  bc.encrypt(Li, new Uint8Array(16));
  for (let i = 0; i < m; i++) {
    multByTwo(Li, Li);
    LTable.push(Uint8Array.from(Li));
  }

  const PPj = new Uint8Array(16);
  for (let j = 0; j < m; j++) {
    xorBlocks(PPj, blk(input, j), LTable[j]);
    aes(blk(C, j), PPj);
  }

  const MP = new Uint8Array(16);
  xorBlocks(MP, blk(C, 0), tweak);
  for (let j = 1; j < m; j++) xorBlocks(MP, MP, blk(C, j));

  const MC = new Uint8Array(16);
  aes(MC, MP);

  const M = new Uint8Array(16);
  xorBlocks(M, MP, MC);
  for (let j = 1; j < m; j++) {
    multByTwo(M, M);
    xorBlocks(blk(C, j), blk(C, j), M);
  }

  const CCC1 = new Uint8Array(16);
  xorBlocks(CCC1, MC, tweak);
  for (let j = 1; j < m; j++) xorBlocks(CCC1, CCC1, blk(C, j));
  C.set(CCC1, 0);

  for (let j = 0; j < m; j++) {
    aes(blk(C, j), blk(C, j));
    xorBlocks(blk(C, j), blk(C, j), LTable[j]);
  }
  return C;
}
