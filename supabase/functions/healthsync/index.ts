// healthsync — receives Apple Health batches from the phone, and hands it the
// weights told to Edith so it can write them into Apple Health.
//
// Routes, all authenticated by the phone's own bearer token:
//
//   POST /api/apple-health/sync               upload → public.health_ingest()
//   POST /api/apple-health/routes             workout GPS routes → public.health_route_ingest()
//   POST /api/apple-health/writeback/pull     weights still to write → public.health_writeback_pull()
//   POST /api/apple-health/writeback/ack      what was written → public.health_writeback_ack()
//   POST /api/apple-health/writeback/disable  the phone's switch off → public.health_writeback_disable()
//
// Each hashes the token and hands it to one database function, which resolves
// the user from it and does everything in a single transaction. See
// supabase/migrations/0009_health.sql, 0034_health_weight_writeback.sql and
// 0036_workout_routes.sql.
//
// There is deliberately no provisioning route and no CORS. The only client is
// a native app; a browser has no business calling this.
//
// Deploy with --no-verify-jwt: the phone sends its own opaque token, not a
// Supabase JWT, so the gateway's JWT check has to be off and this file is the
// whole of the authentication.
//
//   supabase functions deploy healthsync --no-verify-jwt

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  bearerToken,
  dropWritebackEchoes,
  LIMITS,
  ROUTE_LIMITS,
  routePath,
  ValidationError,
  validatePayload,
  validateRoute,
  validateWritebackAck,
  validateWritebackPull,
} from "./validate.js";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const WRITEBACK_BODY_BYTES = 64 * 1024;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads at most `limit` bytes; null if the body is larger. */
async function readCapped(req: Request, limit: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  if (!req.body) return "";

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

type Parsed<T> = { ok: true; tokenHash: string; body: T } | { ok: false; response: Response };

/** Token, size cap, JSON parse and validation — shared by every route. */
async function parse<T>(
  req: Request,
  limit: number,
  validate: (input: unknown) => T,
  { allowEmpty = false } = {},
): Promise<Parsed<T>> {
  // The status codes matter: the app retries 5xx and 429, gives up on other
  // 4xx, and asks for a new token on 401/403.
  const token = bearerToken(req.headers.get("authorization"));
  if (!token) return { ok: false, response: json({ detail: "Missing bearer token" }, 401) };

  const text = await readCapped(req, limit);
  if (text === null) return { ok: false, response: json({ detail: "Payload too large" }, 413) };

  try {
    const input = allowEmpty && text.trim() === "" ? undefined : JSON.parse(text);
    return { ok: true, tokenHash: await sha256Hex(token), body: validate(input) };
  } catch (error) {
    const detail = error instanceof ValidationError ? error.message : "Body is not valid JSON";
    return { ok: false, response: json({ detail }, 400) };
  }
}

// Refusals a database function can answer with, besides a bad token.
const REFUSALS: Record<string, number> = { conflict: 409, too_large: 413 };

/** One RPC, mapped to the app's status contract. */
async function call(
  fn: string,
  args: Record<string, unknown>,
  { logMessage = true } = {},
): Promise<Response | { data: Record<string, unknown> }> {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    // Code and message only. Postgres error *details* can quote the failing
    // row, and a failing row here is somebody's heart rate.
    console.error(fn, "failed", error.code, logMessage ? error.message : "");
    return json({ detail: "Internal server error" }, 500);
  }
  if (!data?.ok) {
    const refused = REFUSALS[data?.error];
    if (refused) return json({ detail: data.detail }, refused);
    return json({ detail: "Invalid or revoked token" }, 401);
  }
  return { data };
}

async function sync(req: Request): Promise<Response> {
  const parsed = await parse(req, LIMITS.bodyBytes, validatePayload);
  if (!parsed.ok) return parsed.response;

  // Weights this phone wrote into HealthKit for the ledger come back up on the
  // next sync. The ledger already has them; storing them again would be echo.
  const { payload, dropped } = dropWritebackEchoes(parsed.body);

  const result = await call("health_ingest", {
    p_token_hash: parsed.tokenHash,
    p_device_id: (req.headers.get("x-device-id") ?? payload.device_id).slice(0, 128),
    p_app_version: (req.headers.get("x-app-version") ?? "").slice(0, 64) || null,
    p_payload: payload,
  });
  if (result instanceof Response) return result;

  const data = result.data;
  console.log("ingested", data.export_id, "received", data.received, "deleted", data.deleted, "echoes", dropped);
  return json(dropped ? { ...data, echoes_dropped: dropped } : data);
}

/** One part of a workout's GPS route, or routes to delete. Never answer 404
 *  here: the app takes that as "no route support" and stops until its next build. */
async function routes(req: Request): Promise<Response> {
  const parsed = await parse(req, ROUTE_LIMITS.bodyBytes, validateRoute);
  if (!parsed.ok) return parsed.response;
  // A cast error's message quotes the value, and a value here is a place.
  const result = await call("health_route_ingest", {
    p_token_hash: parsed.tokenHash,
    p_payload: parsed.body,
  }, { logMessage: false });
  if (result instanceof Response) return result;
  const { completed, duplicates, deleted } = result.data;
  console.log("route upload", "completed", completed, "duplicates", duplicates, "deleted", deleted);
  return json(result.data);
}

async function writebackPull(req: Request): Promise<Response> {
  const parsed = await parse(req, WRITEBACK_BODY_BYTES, validateWritebackPull, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const result = await call("health_writeback_pull", {
    p_token_hash: parsed.tokenHash,
    p_enable: parsed.body.enable,
    p_limit: parsed.body.limit,
  });
  if (result instanceof Response) return result;
  // Counts only: the items are somebody's weight.
  console.log("writeback pull", "enabled", result.data.enabled, "items", (result.data.items as unknown[] | undefined)?.length ?? 0);
  return json(result.data);
}

async function writebackAck(req: Request): Promise<Response> {
  const parsed = await parse(req, WRITEBACK_BODY_BYTES, validateWritebackAck);
  if (!parsed.ok) return parsed.response;
  const result = await call("health_writeback_ack", {
    p_token_hash: parsed.tokenHash,
    p_acks: parsed.body.acks,
  });
  if (result instanceof Response) return result;
  console.log("writeback ack", "sent", parsed.body.acks.length, "stored", result.data.acked);
  return json(result.data);
}

async function writebackDisable(req: Request): Promise<Response> {
  const parsed = await parse(req, WRITEBACK_BODY_BYTES, () => ({}), { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const result = await call("health_writeback_disable", { p_token_hash: parsed.tokenHash });
  if (result instanceof Response) return result;
  return json(result.data);
}

const ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  "/api/apple-health/sync": sync,
  "/api/apple-health/routes": routes,
  "/api/apple-health/writeback/pull": writebackPull,
  "/api/apple-health/writeback/ack": writebackAck,
  "/api/apple-health/writeback/disable": writebackDisable,
};

Deno.serve(async (req: Request) => {
  const path = routePath(new URL(req.url).pathname);

  if (path === "/health" && req.method === "GET") return json({ ok: true });
  const route = ROUTES[path];
  if (!route || req.method !== "POST") return json({ detail: "Not found" }, 404);
  return route(req);
});
