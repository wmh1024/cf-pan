import { useSyncExternalStore } from "react";
import { ApiError, api, authHeaders, errorMessage, parseResponse } from "./api";
import { joinPath } from "./format";
import { t } from "./i18n";
import { listKey, queryClient } from "./query";

/** Above this size, use multipart when the storage supports it (Workers reject bodies > 100 MB). */
const MULTIPART_THRESHOLD = 90 * 1024 * 1024;
const CONCURRENCY = 2;

export type UploadStatus = "pending" | "uploading" | "done" | "error" | "canceled";

export interface UploadTask {
  id: string;
  file: File;
  dir: string;
  multipart: boolean;
  loaded: number;
  status: UploadStatus;
  error?: string;
}

let tasks: UploadTask[] = [];
const listeners = new Set<() => void>();
const aborters = new Map<string, () => void>();

function emit() {
  tasks = [...tasks];
  listeners.forEach((l) => l());
}

function patch(id: string, p: Partial<UploadTask>) {
  const t = tasks.find((x) => x.id === id);
  if (!t) return;
  Object.assign(t, p);
  emit();
}

export function useUploads(): UploadTask[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => tasks,
  );
}

export function enqueueUploads(files: File[], dir: string, multipartSupported: boolean) {
  for (const file of files) {
    tasks.push({
      id: crypto.randomUUID(),
      file,
      dir,
      multipart: multipartSupported && file.size > MULTIPART_THRESHOLD,
      loaded: 0,
      status: "pending",
    });
  }
  emit();
  pump();
}

export function cancelUpload(id: string) {
  aborters.get(id)?.();
  patch(id, { status: "canceled" });
  pump();
}

export function clearFinishedUploads() {
  tasks = tasks.filter((t) => t.status === "pending" || t.status === "uploading");
  emit();
}

function pump() {
  const running = tasks.filter((t) => t.status === "uploading").length;
  const next = tasks.filter((t) => t.status === "pending").slice(0, Math.max(0, CONCURRENCY - running));
  for (const t of next) void run(t);
}

async function run(t: UploadTask) {
  patch(t.id, { status: "uploading" });
  try {
    if (t.multipart) await uploadMultipart(t);
    else await uploadSingle(t);
    patch(t.id, { status: "done", loaded: t.file.size });
    void queryClient.invalidateQueries({ queryKey: listKey(t.dir) });
  } catch (err) {
    if (t.status !== "canceled") patch(t.id, { status: "error", error: errorMessage(err) });
  } finally {
    aborters.delete(t.id);
    pump();
  }
}

/** PUT with XHR so we get upload progress events. */
function xhrPut<T>(
  task: UploadTask,
  url: string,
  body: Blob,
  headers: Record<string, string>,
  onProgress: (loaded: number) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries({ ...authHeaders(), ...headers })) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      const res = new Response(xhr.responseText, { status: xhr.status });
      parseResponse<T>(res).then(resolve, reject);
    };
    xhr.onerror = () => reject(new ApiError(0, "NETWORK", t("网络错误")));
    xhr.onabort = () => reject(new ApiError(0, "ABORTED", t("已取消")));
    aborters.set(task.id, () => xhr.abort());
    xhr.send(body);
  });
}

async function uploadSingle(t: UploadTask) {
  await xhrPut(
    t,
    "/api/fs/put",
    t.file,
    {
      "X-Path": encodeURIComponent(joinPath(t.dir, t.file.name)),
      "Content-Type": t.file.type || "application/octet-stream",
    },
    (loaded) => patch(t.id, { loaded }),
  );
}

async function uploadMultipart(t: UploadTask) {
  const { token, partSize: ps } = await api.fs.multipartInit(
    joinPath(t.dir, t.file.name),
    t.file.size,
    t.file.type || "application/octet-stream",
  );
  const partSize = ps || 20 * 1024 * 1024;
  const parts: { partNumber: number; etag: string }[] = [];
  try {
    for (let offset = 0, partNumber = 1; offset < t.file.size; offset += partSize, partNumber++) {
      const chunk = t.file.slice(offset, offset + partSize);
      const url = `/api/fs/multipart/part?token=${encodeURIComponent(token)}&part=${partNumber}`;
      const { etag } = await xhrPut<{ etag: string }>(t, url, chunk, { "Content-Type": "application/octet-stream" }, (loaded) =>
        patch(t.id, { loaded: offset + loaded }),
      );
      parts.push({ partNumber, etag });
    }
    await api.fs.multipartComplete(token, parts);
  } catch (err) {
    void api.fs.multipartAbort(token).catch(() => {});
    throw err;
  }
}
