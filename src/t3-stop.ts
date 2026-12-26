import crypto from "node:crypto";
import { createPairing, t3Server } from "./t3-server.js";

const REQUEST_TIMEOUT_MS = 8000;
/** What waits in the thread starts when something is stopped, so that has to be stopped as well. */
const MAX_STOPS = 5;
const BETWEEN_STOPS_MS = 600;
/** Never opened. T3 Code only has to say it back. */
const REDIRECT = "http://127.0.0.1/multiplayer";

/**
 * Stops what an AI is doing in one thread, as T3 Code's own Stop button does. The `t3` command can't, so
 * this signs in to T3 Code's tools with a one-time code, the way any other program would, and out again.
 * False if T3 Code couldn't be asked.
 */
export async function stopThread(threadId: string, baseDir?: string): Promise<boolean> {
  const t3 = t3Server(baseDir);
  const code = t3 && (await createPairing(baseDir));
  if (!code) return false;
  const origin = `http://${t3.host.includes(":") ? `[${t3.host}]` : t3.host}:${t3.port}`;
  const send = async (path: string, body: object | URLSearchParams, headers: Record<string, string> = {}) => {
    const form = body instanceof URLSearchParams;
    const res = await fetch(origin + path, {
      method: "POST",
      headers: { ...(form ? {} : { "Content-Type": "application/json" }), ...headers },
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error"
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`T3 Code said ${res.status} to ${path}`);
    return { text, session: res.headers.get("mcp-session-id") };
  };

  try {
    const { client_id } = JSON.parse((await send("/oauth/mcp/register", { client_name: "Multiplayer", redirect_uris: [REDIRECT] })).text) as { client_id: string };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const resource = `${origin}/mcp`;
    const authorization = {
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: crypto.randomBytes(16).toString("base64url"),
      resource
    };
    const decision = { _tag: "pairing-code", access: "full-access", code };
    const { redirectTo } = JSON.parse((await send("/oauth/mcp/decision", { authorization, decision })).text) as { redirectTo: string };
    const grant = {
      grant_type: "authorization_code",
      code: new URL(redirectTo).searchParams.get("code") ?? "",
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource
    };
    const { access_token: token } = JSON.parse((await send("/oauth/mcp/token", new URLSearchParams(grant))).text) as { access_token: string };

    try {
      const headers: Record<string, string> = { Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` };
      const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "multiplayer", version: "1" } };
      const { session } = await send("/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: hello }, headers);
      if (session) headers["Mcp-Session-Id"] = session;
      await send("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, headers);
      for (let id = 1; id <= MAX_STOPS; id++) {
        const call = { name: "t3_thread_interrupt", arguments: { threadId } };
        const { text } = await send("/mcp", { jsonrpc: "2.0", id, method: "tools/call", params: call }, headers);
        if (!text.includes("interrupt_requested")) break; // nothing is going on there any more
        await new Promise((resolve) => setTimeout(resolve, BETWEEN_STOPS_MS));
      }
    } finally {
      await send("/oauth/mcp/revoke", new URLSearchParams({ token, client_id })).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}
