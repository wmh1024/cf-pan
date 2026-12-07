/**
 * AES-128-ECB with PKCS#7 padding (mopan-sdk-go AesEncrypt), built on WebCrypto AES-CBC:
 * encrypting one block with a zero IV yields E(block) as the first 16 output bytes.
 */
const ZERO_IV = new Uint8Array(16);

export async function aesEcbEncrypt(data: string, key: string): Promise<Uint8Array> {
  const plain = new TextEncoder().encode(data);
  const pad = 16 - (plain.length % 16);
  const padded = new Uint8Array(plain.length + pad);
  padded.set(plain);
  padded.fill(pad, plain.length);
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "AES-CBC" }, false, ["encrypt"]);
  const out = new Uint8Array(padded.length);
  for (let i = 0; i < padded.length; i += 16) {
    const enc = await crypto.subtle.encrypt({ name: "AES-CBC", iv: ZERO_IV }, k, padded.subarray(i, i + 16));
    out.set(new Uint8Array(enc, 0, 16), i);
  }
  return out;
}
