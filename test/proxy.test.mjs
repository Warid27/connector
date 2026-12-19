import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/index.js";

const ORIGIN = "https://mcp.example.com";

// A fetch mock that records calls and returns a canned response.
function mockFetch(responseFactory) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return responseFactory(url, init);
  };
  impl.calls = calls;
  return impl;
}

test("protected resource metadata (both paths)", async () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await handleRequest(new Request(ORIGIN + path));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resource, "https://mcp.example.com/mcp");
    assert.deepEqual(body.authorization_servers, [ORIGIN]);
    assert.deepEqual(body.scopes_supported, ["creator"]);
    assert.deepEqual(body.bearer_methods_supported, ["header"]);
  }
});

test("authorization server metadata is single-domain", async () => {
  const res = await handleRequest(
    new Request(ORIGIN + "/.well-known/oauth-authorization-server"),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.issuer, ORIGIN);
  assert.equal(body.authorization_endpoint, ORIGIN + "/oauth/authorize");
  assert.equal(body.token_endpoint, ORIGIN + "/oauth/token");
  assert.equal(body.registration_endpoint, ORIGIN + "/oauth/register");
  assert.equal(body.revocation_endpoint, ORIGIN + "/oauth/revoke");
  assert.deepEqual(body.response_types_supported, ["code"]);
  assert.deepEqual(body.grant_types_supported, [
    "authorization_code",
    "refresh_token",
  ]);
  assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(body.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(body.scopes_supported, ["creator"]);
});

test("authorize redirects to Astrocade, query verbatim, resource rewritten", async () => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: "abc123",
    redirect_uri: "https://example.com/callback",
    state: "xyz",
    code_challenge: "challenge",
    code_challenge_method: "S256",
    scope: "creator",
    resource: "https://mcp.example.com/mcp",
  });
  const res = await handleRequest(
    new Request(`${ORIGIN}/oauth/authorize?${q}`),
  );
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, "https://www.astrocade.com/oauth/authorize");
  assert.equal(loc.searchParams.get("client_id"), "abc123");
  assert.equal(loc.searchParams.get("redirect_uri"), "https://example.com/callback");
  assert.equal(loc.searchParams.get("state"), "xyz");
  assert.equal(loc.searchParams.get("code_challenge"), "challenge");
  assert.equal(loc.searchParams.get("resource"), "https://mcp.astrocade.com/mcp");
});

test("authorize without resource adds nothing", async () => {
  const res = await handleRequest(
    new Request(`${ORIGIN}/oauth/authorize?client_id=abc&state=s`),
  );
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.searchParams.has("resource"), false);
  assert.equal(loc.searchParams.get("client_id"), "abc");
});

test("token POST forwards body with resource rewritten", async () => {
  const fetchImpl = mockFetch(
    () =>
      new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: "the-code",
    client_id: "abc123",
    redirect_uri: "https://example.com/callback",
    code_verifier: "verifier",
    resource: "https://mcp.example.com/mcp",
  });
  const res = await handleRequest(
    new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }),
    fetchImpl,
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access_token, "tok");
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(
    fetchImpl.calls[0].url,
    "https://astrocade-api-prod.com/v3/oauth/token",
  );
  const sent = new URLSearchParams(fetchImpl.calls[0].init.body);
  assert.equal(sent.get("resource"), "https://mcp.astrocade.com/mcp");
  assert.equal(sent.get("code"), "the-code");
  assert.equal(sent.get("code_verifier"), "verifier");
  assert.equal(
    fetchImpl.calls[0].init.headers["Content-Type"],
    "application/x-www-form-urlencoded",
  );
});

test("register forwards known fields, completes scope-less 201 response", async () => {
  // Astrocade's real 201 omits `scope`; strict DCR clients reject that.
  const fetchImpl = mockFetch(
    () =>
      new Response(
        JSON.stringify({
          client_id: "new-client",
          client_name: "Muse",
          redirect_uris: ["https://agent.meta.ai/api/hatch/oauth/callback"],
          client_id_issued_at: 1797654316,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
  );
  const payload = JSON.stringify({
    redirect_uris: ["https://agent.meta.ai/api/hatch/oauth/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "creator",
    client_name: "Muse",
    client_uri: "https://agent.meta.ai",
    software_id: "muse",
    unknown_field: "dropped",
  });
  const res = await handleRequest(
    new Request(ORIGIN + "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    }),
    fetchImpl,
  );
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.client_id, "new-client");
  assert.equal(body.scope, "creator");
  assert.equal(body.client_uri, "https://agent.meta.ai");
  assert.equal(body.software_id, "muse");
  assert.deepEqual(body.redirect_uris, [
    "https://agent.meta.ai/api/hatch/oauth/callback",
  ]);
  assert.equal(
    fetchImpl.calls[0].url,
    "https://astrocade-api-prod.com/v3/oauth/register",
  );
  const sent = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(sent.unknown_field, undefined);
  assert.equal(sent.scope, "creator");
  // Astrocade's gateway 403s requests without a User-Agent; the proxy must
  // always send one on upstream calls.
  assert.match(fetchImpl.calls[0].init.headers["User-Agent"], /^astrocade-mcp-proxy\//);
});

test("upstream error status and body pass through", async () => {
  const fetchImpl = mockFetch(
    () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
  );
  const res = await handleRequest(
    new Request(ORIGIN + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=x",
    }),
    fetchImpl,
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
});

test("/mcp without Authorization returns 401 with resource_metadata", async () => {
  const fetchImpl = mockFetch(() => new Response("should not be called"));
  const res = await handleRequest(
    new Request(ORIGIN + "/mcp", { method: "POST", body: "{}" }),
    fetchImpl,
  );
  assert.equal(res.status, 401);
  const challenge = res.headers.get("WWW-Authenticate");
  assert.match(
    challenge,
    /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
  assert.match(challenge, /scope="creator"/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("/mcp forwards auth + session headers and streams response", async () => {
  const fetchImpl = mockFetch(
    () =>
      new Response("event: message\ndata: {}\n\n", {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Mcp-Session-Id": "session-1",
        },
      }),
  );
  const res = await handleRequest(
    new Request(ORIGIN + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    }),
    fetchImpl,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Mcp-Session-Id"), "session-1");
  assert.match(await res.text(), /event: message/);
  assert.equal(fetchImpl.calls[0].url, "https://mcp.astrocade.com/mcp");
  assert.equal(
    fetchImpl.calls[0].init.headers.Authorization,
    "Bearer secret-token",
  );
  assert.equal(
    fetchImpl.calls[0].init.headers["MCP-Protocol-Version"],
    "2025-03-26",
  );
});

test("unknown paths 404, wrong methods 405", async () => {
  const notFound = await handleRequest(new Request(ORIGIN + "/admin"));
  assert.equal(notFound.status, 404);

  const wrongMethod = await handleRequest(
    new Request(ORIGIN + "/oauth/token", { method: "GET" }),
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "POST");
});

