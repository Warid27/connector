// Astrocade MCP OAuth proxy — single-domain facade for Muse custom connectors.
//
// Muse requires every OAuth endpoint to sit on the issuer domain (or a
// subdomain). Astrocade splits its endpoints across www.astrocade.com
// (authorize) and astrocade-api-prod.com (token/register/revoke), so this
// Worker re-publishes them under one hostname: mcp.example.com.
//
// The proxy stores nothing, logs nothing, and only ever talks to the fixed
// upstream hosts below. It is not an open proxy.

const PROXY_ORIGIN = "https://mcp.example.com";
const PROXY_RESOURCE = `${PROXY_ORIGIN}/mcp`;

const UPSTREAM = {
  authorize: "https://www.astrocade.com/oauth/authorize",
  token: "https://astrocade-api-prod.com/v3/oauth/token",
  register: "https://astrocade-api-prod.com/v3/oauth/register",
  revoke: "https://astrocade-api-prod.com/v3/oauth/revoke",
  mcp: "https://mcp.astrocade.com/mcp",
  resource: "https://mcp.astrocade.com/mcp",
};

const SCOPE = "creator";

// Astrocade's API gateway returns 403 {"message":"Forbidden"} for requests
// without a User-Agent header (Workers subrequests send none by default),
// which broke dynamic client registration. Always identify the proxy.
const USER_AGENT = "astrocade-mcp-proxy/1.0 (+https://mcp.example.com)";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function protectedResourceMetadata() {
  return json({
    resource: PROXY_RESOURCE,
    authorization_servers: [PROXY_ORIGIN],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
  });
}

function authorizationServerMetadata() {
  return json({
    issuer: PROXY_ORIGIN,
    authorization_endpoint: `${PROXY_ORIGIN}/oauth/authorize`,
    token_endpoint: `${PROXY_ORIGIN}/oauth/token`,
    registration_endpoint: `${PROXY_ORIGIN}/oauth/register`,
    revocation_endpoint: `${PROXY_ORIGIN}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: false,
    authorization_response_iss_parameter_supported: false,
  });
}

// GET /oauth/authorize -> 302 to Astrocade, query passed through verbatim
// except `resource`, which Astrocade only knows as its own MCP URL.
function authorizeRedirect(url) {
  const target = new URL(UPSTREAM.authorize);
  for (const [key, value] of url.searchParams) {
    target.searchParams.append(
      key,
      key === "resource" ? UPSTREAM.resource : value,
    );
  }
  return new Response(null, {
    status: 302,
    headers: { Location: target.toString(), ...CORS_HEADERS },
  });
}

// Rewrite a proxy `resource` value to the real Astrocade resource inside a
// token request body (form-encoded per RFC 6749; JSON handled defensively).
function rewriteResourceInBody(body, contentType) {
  if (!body) return body;
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(body);
    if (params.get("resource") === PROXY_RESOURCE) {
      params.set("resource", UPSTREAM.resource);
      return params.toString();
    }
    return body;
  }
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(body);
      if (parsed && parsed.resource === PROXY_RESOURCE) {
        parsed.resource = UPSTREAM.resource;
        return JSON.stringify(parsed);
      }
    } catch {
      // Not JSON after all; forward untouched.
    }
  }
  return body;
}

// Dynamic client registration needs two normalizations (verified live
// 2026-12-19): Astrocade accepts rich MCP-client payloads, but its 201
// response omits `scope` (and any other metadata echo), which strict DCR
// clients such as Muse treat as a rejected registration. So the proxy
// forwards only the registration fields Astrocade understands, then
// completes the response by echoing the requested metadata around the
// client_id Astrocade issued.
const REGISTER_FIELDS = [
  "redirect_uris",
  "grant_types",
  "response_types",
  "token_endpoint_auth_method",
  "scope",
  "client_name",
  "client_uri",
  "logo_uri",
  "contacts",
  "tos_uri",
  "policy_uri",
  "jwks_uri",
  "software_id",
  "software_version",
  "application_type",
];

async function forwardRegister(request, fetchImpl) {
  const rawBody = await request.text();
  let payload = {};
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(
      {
        error: "invalid_client_metadata",
        error_description: "JSON body required",
      },
      400,
    );
  }
  const forwarded = {};
  for (const field of REGISTER_FIELDS) {
    if (payload[field] !== undefined) forwarded[field] = payload[field];
  }
  forwarded.grant_types ??= ["authorization_code", "refresh_token"];
  forwarded.response_types ??= ["code"];
  forwarded.token_endpoint_auth_method ??= "none";
  forwarded.scope ??= SCOPE;

  const upstream = await fetchImpl(UPSTREAM.register, {
    method: "POST",
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json" },
    body: JSON.stringify(forwarded),
    redirect: "manual",
  });
  const text = await upstream.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, {
      status: upstream.status,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
  if (upstream.status >= 200 && upstream.status < 300 && body.client_id) {
    // Echo requested metadata Astrocade left out; never overwrite its values.
    for (const field of REGISTER_FIELDS) {
      if (body[field] === undefined && forwarded[field] !== undefined) {
        body[field] = forwarded[field];
      }
    }
    body.client_id_issued_at ??= Math.floor(Date.now() / 1000);
  }
  return json(body, upstream.status);
}

// POST /oauth/{token,revoke} -> forward to astrocade-api-prod.com.
async function forwardOAuthPost(request, upstreamUrl, fetchImpl, rewrite) {
  const contentType = request.headers.get("Content-Type") ?? "";
  let body = await request.text();
  if (rewrite) body = rewriteResourceInBody(body, contentType);

  const headers = { "User-Agent": USER_AGENT };
  if (contentType) headers["Content-Type"] = contentType;
  const upstream = await fetchImpl(upstreamUrl, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
  });

  const responseHeaders = { ...CORS_HEADERS };
  const upstreamContentType = upstream.headers.get("Content-Type");
  if (upstreamContentType) responseHeaders["Content-Type"] = upstreamContentType;
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

const MCP_FORWARD_HEADERS = [
  "Authorization",
  "Content-Type",
  "Accept",
  "Mcp-Session-Id",
  "MCP-Protocol-Version",
];

// Hop-by-hop / framing headers must not be copied onto a streamed response.
const STRIP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

async function forwardMcp(request, fetchImpl) {
  if (!request.headers.get("Authorization")) {
    return json(
      { error: "unauthorized", error_description: "Bearer token required" },
      401,
      {
        "WWW-Authenticate":
          `Bearer resource_metadata="${PROXY_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`,
      },
    );
  }

  const headers = { "User-Agent": USER_AGENT };
  for (const name of MCP_FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const upstream = await fetchImpl(UPSTREAM.mcp, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
    // Required by the fetch spec when streaming a request body in Node;
    // harmless in Workers.
    ...(hasBody ? { duplex: "half" } : {}),
  });

  const responseHeaders = { ...CORS_HEADERS };
  for (const [name, value] of upstream.headers) {
    if (!STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) {
      responseHeaders[name] = value;
    }
  }
  // Stream the body as-is so SSE responses pass through unbuffered.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

function methodNotAllowed(allowed) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allowed });
}

export async function handleRequest(request, fetchImpl = fetch) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  switch (path) {
    case "/.well-known/oauth-protected-resource":
    case "/.well-known/oauth-protected-resource/mcp":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return protectedResourceMetadata();

    case "/.well-known/oauth-authorization-server":
    case "/.well-known/oauth-authorization-server/mcp":
    case "/.well-known/openid-configuration":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return authorizationServerMetadata();

    case "/oauth/authorize":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return authorizeRedirect(url);

    case "/oauth/token":
      if (request.method !== "POST") return methodNotAllowed("POST");
      return forwardOAuthPost(request, UPSTREAM.token, fetchImpl, true);

    case "/oauth/register":
      if (request.method !== "POST") return methodNotAllowed("POST");
      return forwardRegister(request, fetchImpl);

    case "/oauth/revoke":
      if (request.method !== "POST") return methodNotAllowed("POST");
      return forwardOAuthPost(request, UPSTREAM.revoke, fetchImpl, false);

    case "/mcp":
      return forwardMcp(request, fetchImpl);

    default:
      return json({ error: "not_found" }, 404);
  }
}

export default {
  fetch(request) {
    return handleRequest(request, fetch);
  },
};
