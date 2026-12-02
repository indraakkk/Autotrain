import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterAll, describe, expect, test } from "bun:test"
import { ManagedRuntime } from "effect"
import { createHash, randomBytes } from "node:crypto"
import { demoLayer } from "../src/app/layers.ts"
import { isAllowedRedirectUri, makeRateLimiter } from "../src/http/oauth.ts"
import { makeHttpHandler, resolveIssuer } from "../src/http/server.ts"
import { d } from "./helpers.ts"

const SECRET = "s".repeat(16) + randomBytes(16).toString("hex")
const BASE = "https://autotrain.example"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const runtime = ManagedRuntime.make(demoLayer(d("2026-12-02")))
afterAll(() => runtime.dispose())

let clock = Date.parse("2026-12-02T00:00:00Z")
const handler = makeHttpHandler({ runtime, accessToken: SECRET, publicUrl: BASE, now: () => clock })

const req = (path: string, init: RequestInit = {}) => handler(new Request(`${BASE}${path}`, init))
const form = (o: Record<string, string>) => new URLSearchParams(o)
const initialize = (token: string) =>
  req("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }
    })
  })

const register = async (redirect = CALLBACK, name = "Claude") => {
  const r = await req("/register", { method: "POST", body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) })
  return { status: r.status, body: (await r.json()) as any }
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

const authorizeParams = (clientId: string, challenge: string, extra: Record<string, string> = {}) =>
  form({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${BASE}/mcp`,
    ...extra
  })

/** Full happy path up to tokens. */
const login = async () => {
  const { body: client } = await register()
  const { verifier, challenge } = pkce()
  const params = authorizeParams(client.client_id, challenge)
  const res = await req("/authorize", { method: "POST", body: form({ ...Object.fromEntries(params), secret: SECRET }) })
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!
  const tok = await req("/token", {
    method: "POST",
    body: form({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier })
  })
  return { client, tokens: (await tok.json()) as any, status: tok.status }
}

describe("HTTP basics", () => {
  test("health, landing page and 404", async () => {
    expect(await (await req("/healthz")).text()).toBe("ok")
    expect(await (await req("/")).text()).toContain(`${BASE}/mcp`)
    expect((await req("/nope")).status).toBe(404)
  })

  test("/mcp without or with a wrong token → 401 pointing at the resource metadata", async () => {
    const none = await req("/mcp", { method: "POST", body: "{}" })
    expect(none.status).toBe(401)
    expect(none.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`)
    expect((await initialize("wrong-token")).status).toBe(401)
  })

  test("GET and DELETE on /mcp are 405 (stateless: no SSE stream, no sessions)", async () => {
    const auth = { authorization: `Bearer ${SECRET}` }
    expect((await req("/mcp", { method: "GET", headers: auth })).status).toBe(405)
    expect((await req("/mcp", { method: "DELETE", headers: auth })).status).toBe(405)
  })

  test("static bearer token (AUTOTRAIN_ACCESS_TOKEN) works", async () => {
    const r = await initialize(SECRET)
    expect(r.status).toBe(200)
    expect(((await r.json()) as any).result.serverInfo.name).toBe("autotrain")
  })

  test("refuses to start with a short secret", () => {
    expect(() => makeHttpHandler({ runtime, accessToken: "short" })).toThrow()
  })

  test("issuer comes from config, else from proxy headers", () => {
    const r = new Request("http://10.0.0.5:8787/mcp", { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "app.example" } })
    expect(resolveIssuer(r, undefined)).toBe("https://app.example")
    expect(resolveIssuer(r, "https://configured.example/")).toBe("https://configured.example")
  })
})

describe("OAuth for Claude connectors", () => {
  test("metadata advertises PKCE, DCR and the resource", async () => {
    const prm = (await (await req("/.well-known/oauth-protected-resource/mcp")).json()) as any
    expect(prm).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] })
    const as = (await (await req("/.well-known/oauth-authorization-server")).json()) as any
    expect(as.code_challenge_methods_supported).toEqual(["S256"])
    expect(as.registration_endpoint).toBe(`${BASE}/register`)
  })

  test("full flow: register → sign in → code → tokens → MCP; codes and refresh tokens are single-use", async () => {
    const { client, tokens, status } = await login()
    expect(status).toBe(200)
    expect(tokens.token_type).toBe("Bearer")
    expect((await initialize(tokens.access_token)).status).toBe(200)

    const refresh = () =>
      req("/token", { method: "POST", body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }) })
    const first = await refresh()
    expect(first.status).toBe(200)
    expect((await initialize(((await first.json()) as any).access_token)).status).toBe(200)
    expect((await refresh()).status).toBe(400)
  })

  test("sign-in: wrong secret 401, then rate-limited by the proxy-appended IP and globally", async () => {
    const limited = makeHttpHandler({ runtime, accessToken: SECRET, publicUrl: BASE, now: () => clock })
    const r = await limited(new Request(`${BASE}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK] }) }))
    const client = (await r.json()) as any
    const params = Object.fromEntries(authorizeParams(client.client_id, pkce().challenge))
    const attempt = (xff: string) =>
      limited(new Request(`${BASE}/authorize`, { method: "POST", headers: { "x-forwarded-for": xff }, body: form({ ...params, secret: "guess" }) }))
    expect((await attempt("203.0.113.9")).status).toBe(401)
    for (let i = 0; i < 9; i++) await attempt(`10.0.0.${i}, 203.0.113.9`) // spoofed first hops don't help
    expect((await attempt("1.2.3.4, 203.0.113.9")).status).toBe(429)
    expect((await attempt("198.51.100.7")).status).toBe(401) // another real IP is unaffected…
    for (let i = 0; i < 25; i++) await attempt(`198.51.100.${i}`)
    expect((await attempt("192.0.2.200")).status).toBe(429) // …until the global ceiling
  })

  test("authorization request validation", async () => {
    const { body: client } = await register()
    const { challenge } = pkce()
    // Tampered client id: shown to the user, never redirected.
    const tampered = await req(`/authorize?${authorizeParams(client.client_id.slice(0, -2) + "xx", challenge)}`)
    expect(tampered.status).toBe(400)
    // Redirect URI not registered: shown to the user.
    const wrongRedirect = await req(`/authorize?${authorizeParams(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" })}`)
    expect(wrongRedirect.status).toBe(400)
    // Missing PKCE: error goes back to the client.
    const noPkce = await req(`/authorize?${authorizeParams(client.client_id, challenge, { code_challenge_method: "plain" })}`)
    expect(noPkce.status).toBe(302)
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request")
    // Wrong resource.
    const wrongResource = await req(`/authorize?${authorizeParams(client.client_id, challenge, { resource: "https://other.example/mcp" })}`)
    expect(new URL(wrongResource.headers.get("location")!).searchParams.get("error")).toBe("invalid_target")
  })

  test("token exchange rejects a wrong PKCE verifier and expired codes", async () => {
    const { body: client } = await register()
    const { challenge } = pkce()
    const signIn = await req("/authorize", {
      method: "POST",
      body: form({ ...Object.fromEntries(authorizeParams(client.client_id, challenge)), secret: SECRET })
    })
    const code = new URL(signIn.headers.get("location")!).searchParams.get("code")!
    const exchange = (verifier: string) =>
      req("/token", { method: "POST", body: form({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier }) })
    expect((await exchange(pkce().verifier)).status).toBe(400)
    clock += 6 * 60_000 // codes live 5 minutes
    expect((await exchange(pkce().verifier)).status).toBe(400)
  })

  test("access tokens expire after an hour", async () => {
    const { tokens } = await login()
    expect((await initialize(tokens.access_token)).status).toBe(200)
    clock += 61 * 60_000
    expect((await initialize(tokens.access_token)).status).toBe(401)
  })

  test("tokens are bound to this server's resource and secret", async () => {
    const { tokens } = await login()
    const otherSecret = makeHttpHandler({ runtime, accessToken: "x".repeat(40), publicUrl: BASE, now: () => clock })
    const r = await otherSecret(
      new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` }, body: "{}" })
    )
    expect(r.status).toBe(401)
    const otherHost = makeHttpHandler({ runtime, accessToken: SECRET, publicUrl: "https://other.example", now: () => clock })
    const r2 = await otherHost(
      new Request("https://other.example/mcp", { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` }, body: "{}" })
    )
    expect(r2.status).toBe(401)
  })

  test("registration only accepts Claude or loopback redirect URIs; the sign-in page names the return host", async () => {
    expect((await register("http://evil.example/cb")).status).toBe(400)
    expect((await register("https://evil.example/cb")).status).toBe(400)
    expect((await register("https://claude.ai.evil.example/cb")).status).toBe(400)
    expect((await register("javascript:alert(1)")).status).toBe(400)
    expect(isAllowedRedirectUri("http://localhost:33418/callback")).toBe(true)
    expect(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback")).toBe(true)
    expect(isAllowedRedirectUri("https://inspector.example/cb", ["inspector.example"])).toBe(true)
    const page = await (await req(`/authorize?${authorizeParams((await register()).body.client_id, pkce().challenge)}`)).text()
    expect(page).toContain("you return to <b>claude.ai</b>")
    const { body: client } = await register(CALLBACK, "<script>alert(1)</script>")
    const html = await (await req(`/authorize?${authorizeParams(client.client_id, pkce().challenge)}`)).text()
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).toContain("&lt;script&gt;")
  })

  test("oversized registration bodies are refused", async () => {
    const big = JSON.stringify({ client_name: "x".repeat(70_000), redirect_uris: [CALLBACK] })
    expect((await req("/register", { method: "POST", body: big })).status).toBe(413)
  })

  test("rate limiter forgets old attempts", () => {
    let t = 0
    const allow = makeRateLimiter(2, 1000, () => t)
    expect([allow("a"), allow("a"), allow("a")]).toEqual([true, true, false])
    t = 1500
    expect(allow("a")).toBe(true)
  })
})

describe("over a real socket with the MCP SDK client", () => {
  test("lists tools and calls one with the bearer token", async () => {
    const server = Bun.serve({ port: 0, fetch: makeHttpHandler({ runtime, accessToken: SECRET }) })
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${SECRET}` } }
      })
      const client = new Client({ name: "socket-test", version: "0" })
      await client.connect(transport)
      expect((await client.listTools()).tools.length).toBe(10)
      const r = await client.callTool({ name: "athlete_profile", arguments: { asOf: "2026-12-02" } })
      expect(r.isError).toBeFalsy()
      await client.close()
    } finally {
      await server.stop(true)
    }
  })
})
