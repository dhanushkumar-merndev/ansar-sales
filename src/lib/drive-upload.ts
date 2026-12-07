"use client";

// Browser → Google Drive, through a resumable session the server opened (startProjectUpload). The session
// URL authorizes only this one upload; no Google token reaches the browser. Chunks are sent one after the
// other (Drive needs them in order), each retried after asking Drive how much it already has.

import { UploadCancelled } from "@/lib/multipart-upload";

/** A multiple of 256 KiB, as Drive requires for every chunk but the last. */
const CHUNK = 16 * 1024 * 1024;

/** Raised when Drive couldn't be reached at all (e.g. blocked), so the caller can fall back to Tigris. */
export class DriveUnreachable extends Error {}

type Reply = { status: number; range: string | null; body: string };

function send(url: string, body: Blob | null, contentRange: string, signal: AbortSignal, onProgress?: (sent: number) => void) {
  return new Promise<Reply>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Range", contentRange);
    if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => resolve({ status: xhr.status, range: xhr.getResponseHeader("Range"), body: xhr.responseText });
    xhr.onerror = () => reject(new DriveUnreachable("network error"));
    xhr.onabort = () => reject(new UploadCancelled());
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

/** How many bytes Drive already holds (from a 308's Range header), or null when it doesn't say. */
const received = (r: Reply) => {
  const m = r.range?.match(/bytes=0-(\d+)/);
  return m ? Number(m[1]) + 1 : null;
};

/** Uploads the file to the session; resolves with the Drive file id. */
export async function uploadToDrive(sessionUrl: string, file: File, signal: AbortSignal, onProgress: (sent: number) => void): Promise<string> {
  const size = file.size;
  let offset = 0;
  let failures = 0;
  while (true) {
    if (signal.aborted) throw new UploadCancelled();
    const end = Math.min(size, offset + CHUNK) - 1;
    let reply: Reply;
    try {
      reply = await send(sessionUrl, file.slice(offset, end + 1), `bytes ${offset}-${end}/${size}`, signal, (b) => onProgress(offset + b));
    } catch (e) {
      if (e instanceof UploadCancelled || signal.aborted) throw e;
      // The very first request failing means Drive can't be reached from here at all.
      if (offset === 0 && failures === 0 && e instanceof DriveUnreachable) throw e;
      if (++failures > 4) throw new Error("upload to Google Drive failed");
      await new Promise((r) => setTimeout(r, 1000 * failures));
      // Ask where to continue.
      const status = await send(sessionUrl, null, `bytes */${size}`, signal).catch(() => null);
      if (status && (status.status === 200 || status.status === 201)) return (JSON.parse(status.body) as { id: string }).id;
      // Without a readable Range header, resend from the last chunk Drive confirmed.
      const have = status?.status === 308 ? received(status) : null;
      if (have !== null) offset = have;
      continue;
    }
    if (reply.status === 200 || reply.status === 201) return (JSON.parse(reply.body) as { id: string }).id;
    if (reply.status === 308) {
      const have = received(reply);
      offset = have !== null && have > offset ? have : end + 1;
      failures = 0;
      onProgress(offset);
      continue;
    }
    if (reply.status >= 500 || reply.status === 429) {
      if (++failures > 4) throw new Error(`upload to Google Drive failed (${reply.status})`);
      await new Promise((r) => setTimeout(r, 1000 * failures));
      continue;
    }
    if (offset === 0 && (reply.status === 0 || reply.status === 403)) throw new DriveUnreachable(`refused (${reply.status})`);
    throw new Error(`upload to Google Drive failed (${reply.status})`);
  }
}
