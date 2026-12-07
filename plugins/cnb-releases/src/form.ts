/**
 * Streaming multipart/form-data body: [fields + file part header] + file bytes + closing boundary,
 * sent with a known Content-Length so the file is never buffered (unless its size is unknown).
 */
import type { FileStream } from "@cf-pan/sdk";

const enc = new TextEncoder();

/** Same escaping as Go's mime/multipart `CreateFormFile`. */
const escapeQuotes = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export async function multipartFileBody(
  file: FileStream,
  fields: [string, string][] = [],
  fieldName = "file",
): Promise<{ body: ReadableStream<Uint8Array>; contentType: string; fileSize: number }> {
  let stream = file.stream;
  let size = file.size;
  if (size < 0) {
    const buf = await new Response(stream).arrayBuffer();
    size = buf.byteLength;
    stream = new Response(buf).body!;
  }
  const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
  let head = "";
  for (const [k, v] of fields) head += `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuotes(k)}"\r\n\r\n${v}\r\n`;
  head +=
    `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuotes(fieldName)}"; filename="${escapeQuotes(file.name)}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`;
  const headBytes = enc.encode(head);
  const tailBytes = enc.encode(`\r\n--${boundary}--\r\n`);

  const fl = new FixedLengthStream(headBytes.length + size + tailBytes.length);
  const writer = fl.writable.getWriter();
  (async () => {
    await writer.write(headBytes);
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.write(tailBytes);
    await writer.close();
  })().catch((e) => writer.abort(e).catch(() => {}));
  return { body: fl.readable, contentType: `multipart/form-data; boundary=${boundary}`, fileSize: size };
}
