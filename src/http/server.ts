/**
 * Remote MCP over HTTP (Streamable HTTP, stateless, JSON responses) for Claude custom connectors.
 *
 *   GET  /                                      what this is and the connector URL
 *   GET  /healthz                               liveness
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server       RFC 8414
 *   POST /register · GET/POST /authorize · POST /token  OAuth (see oauth.ts)
 *   POST /mcp                                   MCP, requires Authorization: Bearer <access token | AUTOTRAIN_ACCESS_TOKEN>
 *
 * Each /mcp request gets a fresh MCP Server + transport, so no session state lives in memory. The Effect
 * runtime is either shared by all requests (Bun/Docker: one Garmin token cache, request gate and response
 * cache per process) or created per request (Cloudflare Workers, where one request may not wait on another
 * request's I/O); see `useRuntime`.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { ManagedRuntime } from "effect"
import type { ToolDeps } from "../app/tools.ts"
import { createMcpServer } from "../mcp/server.ts"
import { makeOAuth, makeRateLimiter, safeEqual } from "./oauth.ts"

export type AppRuntime = ManagedRuntime.ManagedRuntime<ToolDeps, never>

/** Runs `f` on a runtime and cleans up afterwards (per-request runtimes are disposed once `f` settles). */
export type UseRuntime = <A>(f: (runtime: AppRuntime) => Promise<A>) => Promise<A>

/** One runtime for every request (a long-running process). */
export type RuntimeSource = { readonly runtime: AppRuntime } | { readonly useRuntime: UseRuntime }

export type HttpOptions = RuntimeSource & {
  /** Static bearer token and the owner's sign-in secret. At least 32 characters. */
  readonly accessToken: string
  /** Public base URL (https://host). Derived from forwarded headers when absent. */
  readonly publicUrl?: string | undefined
  readonly now?: () => number
  readonly log?: (line: string) => void
  /** Extra OAuth redirect hosts for MCP clients other than Claude (AUTOTRAIN_ALLOWED_REDIRECT_HOSTS). */
  readonly extraRedirectHosts?: ReadonlyArray<string>
}

export const MIN_ACCESS_TOKEN_LENGTH = 32
const MAX_BODY_BYTES = 1_048_576
const MAX_FORM_BYTES = 65_536

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers }
  })

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version" }

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c] as string)

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222}` +
      `input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box}button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem}` +
      `.err{color:#b00020}.muted{color:#666;font-size:.9rem}</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer"
      }
    }
  )

/** Public base URL: configured, or rebuilt from the proxy's forwarded headers. */
export const resolveIssuer = (req: Request, configured: string | undefined): string => {
  if (configured) return configured.replace(/\/+$/, "")
  const url = new URL(req.url)
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? url.protocol.replace(":", "")
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ?? req.headers.get("host") ?? url.host
  return `${proto}://${host}`
}

/**
 * The hop the platform's proxy appended (last X-Forwarded-For entry). Earlier entries are whatever the
 * client sent, so keying on them would let an attacker reset the limiter by inventing addresses.
 */
const clientIp = (req: Request) => req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "direct"

const readText = async (req: Request, limit: number): Promise<string | undefined> => {
  const length = Number(req.headers.get("content-length") ?? "0")
  if (length > limit) return undefined
  const text = await req.text()
  return text.length > limit ? undefined : text
}

const readForm = async (req: Request): Promise<URLSearchParams | undefined> => {
  const text = await readText(req, MAX_FORM_BYTES)
  if (text === undefined) return undefined
  const type = req.headers.get("content-type") ?? ""
  if (type.includes("application/json")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      return new URLSearchParams(Object.entries(obj).flatMap(([k, v]): Array<[string, string]> => (typeof v === "string" ? [[k, v]] : [])))
    } catch {
      return undefined
    }
  }
  return new URLSearchParams(text)
}

export const makeHttpHandler = (options: HttpOptions) => {
  if (options.accessToken.length < MIN_ACCESS_TOKEN_LENGTH) {
    throw new Error(`AUTOTRAIN_ACCESS_TOKEN must be at least ${MIN_ACCESS_TOKEN_LENGTH} characters`)
  }
  const oauth = makeOAuth({
    ownerSecret: options.accessToken,
    ...(options.now ? { now: options.now } : {}),
    ...(options.extraRedirectHosts ? { extraRedirectHosts: options.extraRedirectHosts } : {})
  })
  // Per client IP, plus a global ceiling that holds even if addresses are spoofed.
  const allowSignInFrom = makeRateLimiter(10, 15 * 60_000, options.now)
  const allowAnySignIn = makeRateLimiter(30, 15 * 60_000, options.now)
  const log = options.log ?? (() => undefined)
  const useRuntime: UseRuntime = "useRuntime" in options ? options.useRuntime : (f) => f(options.runtime)

  const signInPage = (
    a: { clientName: string; redirectUri: string; params: URLSearchParams },
    error: string | undefined,
    status = 200
  ) => {
    const hidden = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
      .flatMap((k) => {
        const v = a.params.get(k)
        return v === null ? [] : [`<input type="hidden" name="${k}" value="${escapeHtml(v)}">`]
      })
      .join("")
    return page(
      "Autotrain sign-in",
      `<h1>Connect Autotrain</h1><p><b>${escapeHtml(a.clientName)}</b> wants access to your Autotrain server ` +
        `(your Garmin training data and plans).</p>` +
        `<p>After you allow it, you return to <b>${escapeHtml(new URL(a.redirectUri).host)}</b>. ` +
        `If you did not just add a connector there, do not continue.</p>` +
        (error ? `<p class="err">${escapeHtml(error)}</p>` : "") +
        `<form method="post" action="/authorize">${hidden}<label>Server secret (AUTOTRAIN_ACCESS_TOKEN)<br>` +
        `<input type="password" name="secret" autocomplete="current-password" required autofocus></label>` +
        `<button type="submit">Allow access</button></form>` +
        `<p class="muted">Only you should know this secret. It is set on your server, not your Garmin password.</p>`,
      status
    )
  }

  const redirectWithError = (uri: string, error: { error: string; error_description: string }, state: string | undefined) => {
    const u = new URL(uri)
    u.searchParams.set("error", error.error)
    u.searchParams.set("error_description", error.error_description)
    if (state !== undefined) u.searchParams.set("state", state)
    return Response.redirect(u.toString(), 302)
  }

  const authorized = (req: Request, issuer: string): boolean => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "")
    if (match === null) return false
    const bearer = match[1] as string
    return safeEqual(bearer, options.accessToken) || oauth.verifyAccess(bearer, `${issuer}/mcp`)
  }

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    const issuer = resolveIssuer(req, options.publicUrl)
    const path = url.pathname.replace(/\/+$/, "") || "/"

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET, POST, OPTIONS" } })

    switch (path) {
      case "/healthz":
        return new Response("ok", { headers: { "content-type": "text/plain" } })
      case "/":
        return page(
          "Autotrain",
          `<h1>Autotrain MCP server</h1><p>Add this URL to Claude as a custom connector:</p><p><code>${escapeHtml(issuer)}/mcp</code></p>`
        )
      case "/.well-known/oauth-protected-resource":
      case "/.well-known/oauth-protected-resource/mcp":
        return json(oauth.protectedResource(issuer), 200, CORS)
      case "/.well-known/oauth-authorization-server":
        return json(oauth.authorizationServer(issuer), 200, CORS)
      case "/register": {
        if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405)
        const text = await readText(req, MAX_FORM_BYTES)
        if (text === undefined) return json({ error: "invalid_client_metadata", error_description: "body too large" }, 413)
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          return json({ error: "invalid_client_metadata", error_description: "body must be JSON" }, 400)
        }
        const r = oauth.register(body)
        return json(r.json, r.status, CORS)
      }
      case "/authorize": {
        const params = req.method === "POST" ? await readForm(req) : url.searchParams
        if (params === undefined) return page("Autotrain", "<p class=\"err\">Request too large.</p>", 413)
        const check = oauth.checkAuthorize(params, issuer)
        if ("fatal" in check) return page("Autotrain", `<h1>Cannot connect</h1><p class="err">${escapeHtml(check.fatal)}</p>`, 400)
        if ("redirect" in check) return redirectWithError(check.redirect.uri, check.redirect.error, check.redirect.state)
        const client = { clientName: check.ok.clientName, redirectUri: check.ok.redirectUri, params }
        if (req.method !== "POST") return signInPage(client, undefined)
        if (!allowSignInFrom(clientIp(req)) || !allowAnySignIn("all")) {
          return signInPage(client, "Too many attempts. Try again in 15 minutes.", 429)
        }
        if (!safeEqual(params.get("secret") ?? "", options.accessToken)) {
          log("oauth: sign-in rejected")
          return signInPage(client, "That secret is not correct.", 401)
        }
        log(`oauth: access granted to ${check.ok.clientName}`)
        return Response.redirect(oauth.issueCode(check.ok, issuer), 302)
      }
      case "/token": {
        if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405)
        const params = await readForm(req)
        if (params === undefined) return json({ error: "invalid_request", error_description: "unreadable body" }, 400)
        const r = oauth.token(params)
        return json(r.json, r.status, CORS)
      }
      case "/mcp": {
        if (!authorized(req, issuer)) {
          return json({ error: "unauthorized", error_description: "Bearer token required" }, 401, {
            "www-authenticate": `Bearer realm="autotrain", resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`
          })
        }
        // Stateless server: no standalone SSE stream (GET) and no sessions (DELETE). The spec allows 405 for both.
        if (req.method !== "POST") {
          return json({ error: "method_not_allowed", error_description: "use POST" }, 405, { allow: "POST" })
        }
        return useRuntime(async (runtime) => {
          const server = createMcpServer(runtime)
          // No sessionIdGenerator: stateless mode. JSON responses are complete when handleRequest returns.
          const transport = new WebStandardStreamableHTTPServerTransport({
            enableJsonResponse: true,
            maxRequestBodySize: MAX_BODY_BYTES
          })
          await server.connect(transport)
          try {
            return await transport.handleRequest(req)
          } finally {
            await server.close()
          }
        })
      }
      default:
        return json({ error: "not_found" }, 404)
    }
  }

  return async (req: Request): Promise<Response> => {
    const started = Date.now()
    try {
      const res = await handle(req)
      log(`${req.method} ${new URL(req.url).pathname} ${res.status} ${Date.now() - started}ms`)
      return res
    } catch (e) {
      log(`${req.method} ${new URL(req.url).pathname} 500 ${e instanceof Error ? e.message : String(e)}`)
      return json({ error: "server_error" }, 500)
    }
  }
}
