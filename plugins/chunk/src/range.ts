/**
 * Read a byte range of a file that lives on another cf-pan mount, whatever form its
 * driver's `link()` takes (URL with or without headers, or a body stream).
 */
import { DriverError, errorFromStatus, type HostFS } from "@cf-pan/sdk";

const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });

/** Drop the first `skip` bytes of `src` and stop after `limit` bytes (undefined = no limit). */
export function sliceStream(src: ReadableStream<Uint8Array>, skip: number, limit?: number): ReadableStream<Uint8Array> {
  if (skip === 0 && limit === undefined) return src;
  const reader = src.getReader();
  let toSkip = skip;
  let left = limit ?? Infinity;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      for (;;) {
        if (left <= 0) {
          await reader.cancel().catch(() => {});
          ctrl.close();
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (left !== Infinity) ctrl.error(new DriverError("UPSTREAM", "file is shorter than expected"));
          else ctrl.close();
          return;
        }
        let chunk = value;
        if (toSkip > 0) {
          const n = Math.min(toSkip, chunk.length);
          toSkip -= n;
          chunk = chunk.subarray(n);
        }
        if (chunk.length > left) chunk = chunk.subarray(0, left);
        if (chunk.length === 0) continue;
        left -= chunk.length;
        ctrl.enqueue(chunk);
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Open `[offset, offset + length)` of `path` (an absolute cf-pan path).
 * `length` undefined = until the end of the file.
 */
export async function openRange(
  fs: HostFS,
  fetcher: typeof fetch,
  path: string,
  offset: number,
  length?: number,
): Promise<ReadableStream<Uint8Array>> {
  if (length === 0) return empty();
  const partial = offset > 0 || length !== undefined;
  const link = await fs.link(path, partial ? { range: { offset, length } } : {});
  if ("url" in link) {
    const headers = new Headers(link.headers);
    if (partial) headers.set("range", `bytes=${offset}-${length !== undefined ? offset + length - 1 : ""}`);
    const res = await fetcher(link.url, { headers, redirect: "follow" });
    if (!res.ok) {
      await res.body?.cancel();
      throw errorFromStatus(res.status, `reading ${path} failed`);
    }
    const body = res.body ?? empty();
    // A 200 means the upstream ignored the Range header and sent the whole file.
    return sliceStream(body, partial && res.status !== 206 ? offset : 0, length);
  }
  const served = link.range?.offset ?? 0;
  return sliceStream(link.body, Math.max(0, offset - served), length);
}
