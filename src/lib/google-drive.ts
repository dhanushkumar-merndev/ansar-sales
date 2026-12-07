import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

// Google Drive REST (v3) for project files. Server only: the browser never holds a Google token.
// The admin's refresh token is in Vault (drive_refresh_token); access tokens are cached per company
// in memory for their lifetime.

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
/**
 * Full Drive access: files the admin adds straight in the Drive folders must be visible to the sync
 * (the narrower drive.file scope only sees files this app created).
 */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

export class DriveAuthError extends Error {}
export class DriveError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function driveConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function oauthClient() {
  const id = process.env.GOOGLE_CLIENT_ID;
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!id || !secret) throw new Error("Google Drive isn't set up (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)");
  return { id, secret };
}

export function authUrl(redirectUri: string, state: string) {
  const q = new URLSearchParams({
    client_id: oauthClient().id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    // Always ask, so Google returns a refresh token even when the account approved this app before.
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${q}`;
}

export async function exchangeCode(code: string, redirectUri: string) {
  const { id, secret } = oauthClient();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
  if (!res.ok || !body.access_token) throw new DriveAuthError("Google didn't accept the sign-in. Please try again.");
  return body;
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------
const tokens = new Map<string, { token: string; expires: number }>();

async function refresh(companyId: string) {
  const admin = createAdminClient();
  const { data: refreshToken } = await admin.rpc("drive_refresh_token", { p_company_id: companyId });
  if (!refreshToken) throw new DriveAuthError("Google Drive isn't connected.");
  const { id, secret } = oauthClient();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: id, client_secret: secret, grant_type: "refresh_token" }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !body.access_token) {
    if (body.error === "invalid_grant") {
      // Access was removed in the Google account (or the token expired): the admin must reconnect.
      await admin.from("drive_connections")
        .update({ status: "error", last_error: "Google access was removed or expired. Reconnect Google Drive in Settings." })
        .eq("company_id", companyId);
      tokens.delete(companyId);
      throw new DriveAuthError("Google Drive access was removed. Reconnect it in Settings.");
    }
    throw new DriveError("Couldn't reach Google. Please try again.", res.status);
  }
  const entry = { token: body.access_token, expires: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 120) * 1000 };
  tokens.set(companyId, entry);
  return entry.token;
}

export async function accessToken(companyId: string, force = false) {
  const hit = tokens.get(companyId);
  if (!force && hit && hit.expires > Date.now()) return hit.token;
  return refresh(companyId);
}

/** Forget a company's cached token (after disconnect). */
export function dropToken(companyId: string) {
  tokens.delete(companyId);
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Authorized Drive request. A 401 refreshes the token once. Rate limits and server errors are retried
 * (twice, with backoff) only for idempotent requests or when Google refused before doing anything (429).
 */
export async function driveFetch(companyId: string, url: string, init: RequestInit & { idempotent?: boolean } = {}) {
  let token = await accessToken(companyId);
  for (let attempt = 0; ; attempt++) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const res = await fetch(url, { ...init, headers });
    if (res.status === 401 && attempt === 0) {
      token = await accessToken(companyId, true);
      continue;
    }
    const retriable = RETRY_STATUS.has(res.status) && (init.idempotent || res.status === 429 || init.method === undefined || init.method === "GET");
    if (retriable && attempt < 2) {
      await res.body?.cancel().catch(() => undefined);
      const after = Number(res.headers.get("retry-after"));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 800 * 2 ** attempt));
      continue;
    }
    return res;
  }
}

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new DriveError(`Google Drive: ${what} failed (${res.status}) ${detail.slice(0, 200)}`, res.status);
  }
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Files and folders
// ---------------------------------------------------------------------------
export type DriveFile = {
  id: string; name: string; mimeType: string; parents?: string[]; trashed?: boolean; size?: string;
  appProperties?: Record<string, string>; webViewLink?: string;
};
const FILE_FIELDS = "id,name,mimeType,parents,trashed,size,appProperties";

export async function aboutEmail(accessTokenValue: string) {
  const res = await fetch(`${API}/about?fields=user(emailAddress)`, { headers: { Authorization: `Bearer ${accessTokenValue}` } });
  const body = await json<{ user?: { emailAddress?: string } }>(res, "reading the account");
  if (!body.user?.emailAddress) throw new DriveError("Google didn't share the account's email.", 400);
  return body.user.emailAddress;
}

export async function createFolderWithToken(accessTokenValue: string, name: string, parentId?: string) {
  const res = await fetch(`${API}/files?fields=id,name`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessTokenValue}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) }),
  });
  return json<{ id: string; name: string }>(res, "creating a folder");
}

export async function startPageTokenWithToken(accessTokenValue: string) {
  const res = await fetch(`${API}/changes/startPageToken`, { headers: { Authorization: `Bearer ${accessTokenValue}` } });
  return (await json<{ startPageToken: string }>(res, "starting the change feed")).startPageToken;
}

export async function getFileWithToken(accessTokenValue: string, id: string) {
  const res = await fetch(`${API}/files/${encodeURIComponent(id)}?fields=${FILE_FIELDS}`, { headers: { Authorization: `Bearer ${accessTokenValue}` } });
  if (res.status === 404) return null;
  return json<DriveFile>(res, "reading a file");
}

export async function createFolder(companyId: string, name: string, parentId: string) {
  const res = await driveFetch(companyId, `${API}/files?fields=id,name`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
  });
  return json<{ id: string; name: string }>(res, "creating a folder");
}

/** A folder at the top of the connected account's My Drive. */
export async function createRootFolder(companyId: string, name: string) {
  const res = await driveFetch(companyId, `${API}/files?fields=id,name`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME }),
  });
  return json<{ id: string; name: string }>(res, "creating a folder");
}

/** Shares a folder with a Google account (Google emails them a link). Returns the permission id. */
export async function addPermission(companyId: string, fileId: string, email: string, role: "reader" | "writer") {
  const q = new URLSearchParams({ sendNotificationEmail: "true", fields: "id" });
  const res = await driveFetch(companyId, `${API}/files/${encodeURIComponent(fileId)}/permissions?${q}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "user", role, emailAddress: email }),
  });
  return (await json<{ id: string }>(res, "sharing")).id;
}

/** Removes a share. Already gone counts as done. */
export async function removePermission(companyId: string, fileId: string, permissionId: string) {
  const res = await driveFetch(companyId, `${API}/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`, {
    method: "DELETE", idempotent: true,
  });
  if (res.status === 404 || res.ok) return;
  await json(res, "removing a share");
}

export async function getFile(companyId: string, id: string) {
  const res = await driveFetch(companyId, `${API}/files/${encodeURIComponent(id)}?fields=${FILE_FIELDS}`);
  if (res.status === 404) return null;
  return json<DriveFile>(res, "reading a file");
}

/** Rename, move (add/remove parents) or trash/untrash. Missing files are ignored (returns false). */
export async function updateFile(companyId: string, id: string, change: { name?: string; trashed?: boolean; addParents?: string; removeParents?: string }) {
  const q = new URLSearchParams({ fields: "id" });
  if (change.addParents) q.set("addParents", change.addParents);
  if (change.removeParents) q.set("removeParents", change.removeParents);
  const body: Record<string, unknown> = {};
  if (change.name !== undefined) body.name = change.name;
  if (change.trashed !== undefined) body.trashed = change.trashed;
  const res = await driveFetch(companyId, `${API}/files/${encodeURIComponent(id)}?${q}`, {
    method: "PATCH", idempotent: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.status === 404) return false;
  await json(res, "updating a file");
  return true;
}

/** Moves to the Drive trash (recoverable there for 30 days); never deletes for good. */
export const trashFile = (companyId: string, id: string) => updateFile(companyId, id, { trashed: true });

/**
 * Opens a resumable upload and returns its session URL. With `origin` the browser may PUT the bytes to
 * it directly (CORS); the URL itself authorizes the upload, so it is only handed to the uploader.
 */
export async function startResumableUpload(companyId: string, f: {
  name: string; parentId: string; mimeType: string; size: number; appProperties?: Record<string, string>; origin?: string;
}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": f.mimeType,
    "X-Upload-Content-Length": String(f.size),
  };
  if (f.origin) headers.Origin = f.origin;
  const res = await driveFetch(companyId, `${UPLOAD}/files?uploadType=resumable&fields=${FILE_FIELDS}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: f.name, parents: [f.parentId], mimeType: f.mimeType, ...(f.appProperties ? { appProperties: f.appProperties } : {}) }),
  });
  const location = res.headers.get("location");
  if (!res.ok || !location) {
    const detail = await res.text().catch(() => "");
    throw new DriveError(`Google Drive: starting the upload failed (${res.status}) ${detail.slice(0, 200)}`, res.status);
  }
  return location;
}

/** Server-side upload of a whole stream to a session from startResumableUpload (copying old files). */
export async function uploadStream(sessionUrl: string, body: ReadableStream<Uint8Array>, size: number, mimeType: string) {
  const res = await fetch(sessionUrl, {
    method: "PUT",
    headers: { "Content-Length": String(size), "Content-Type": mimeType },
    body,
    // Node's fetch needs this to send a stream.
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  return json<DriveFile>(res, "uploading");
}

/** The file's bytes (optionally a Range), as Google answers them. */
export function download(companyId: string, id: string, range?: string | null) {
  return driveFetch(companyId, `${API}/files/${encodeURIComponent(id)}?alt=media`, range ? { headers: { Range: range } } : {});
}

export type DriveChange = { fileId: string; removed?: boolean; file?: DriveFile };

export async function listChanges(companyId: string, pageToken: string) {
  const q = new URLSearchParams({
    pageToken, pageSize: "200", spaces: "drive", includeRemoved: "true", restrictToMyDrive: "true",
    fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
  });
  const res = await driveFetch(companyId, `${API}/changes?${q}`);
  return json<{ nextPageToken?: string; newStartPageToken?: string; changes: DriveChange[] }>(res, "reading changes");
}

export async function startPageToken(companyId: string) {
  const res = await driveFetch(companyId, `${API}/changes/startPageToken`);
  return (await json<{ startPageToken: string }>(res, "starting the change feed")).startPageToken;
}

/** "Plan.pdf", 2 → "Plan (v2).pdf": each version is its own file in Drive. */
export function versionName(name: string, versionNo: number) {
  if (versionNo <= 1) return name;
  const m = name.match(/^(.*?)(\.[A-Za-z0-9]{1,8})?$/);
  return `${m?.[1] ?? name} (v${versionNo})${m?.[2] ?? ""}`;
}

/** The CRM name for a Drive file name: drops the " (vN)" that versionName added. */
export function baseName(driveName: string) {
  return driveName.replace(/ \(v\d+\)(?=\.[A-Za-z0-9]{1,8}$|$)/, "");
}

export const driveFolderUrl = (id: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
