#!/usr/bin/env node
/**
 * Local/Remote RollingGo Hotel MCP v2.4 diagnostic & OAuth PKCE helper.
 *
 * Usage:
 *   node scripts/probe-rollinggo.mjs auth-url --node cn|ai
 *   node scripts/probe-rollinggo.mjs exchange --url "<callback url with ?code=...&state=...>"
 *   node scripts/probe-rollinggo.mjs probe --node cn|ai [--with-quote]
 *   node scripts/probe-rollinggo.mjs status
 *
 * Tokens & PKCE verifiers are stored strictly with 0600 permissions inside the scratch dir
 * (or ROLLINGGO_DEBUG_DIR) and raw tokens are NEVER printed to stdout/stderr.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const NODES = {
  cn: {
    node: "cn",
    label: "Mainland China (.cn)",
    apiBase: "https://api.rollinggo.cn",
    mcpUrl: "https://mcp.rollinggo.cn/mcp/hotel",
    sampleSearch: {
      originQuery: "上海浦东机场附近四星以上酒店，含免费WiFi",
      place: "上海浦东国际机场",
      placeType: "机场",
      countryCode: "CN",
      size: 3,
    },
  },
  ai: {
    node: "ai",
    label: "Overseas / HK / MO / TW (.ai)",
    apiBase: "https://api.rollinggo.ai",
    mcpUrl: "https://mcp.rollinggo.ai/mcp/hotel",
    sampleSearch: {
      originQuery: "Tokyo Shibuya 4-star+ hotels near Shibuya station",
      place: "Tokyo",
      placeType: "城市",
      countryCode: "JP",
      size: 3,
    },
  },
};

const CLIENT_ID = process.env.ROLLINGGO_CLIENT_ID || "SYC3640";
const REDIRECT_URI =
  process.env.ROLLINGGO_REDIRECT_URI ||
  "https://app.bitvoya.com/api/oauth/rollinggo/callback";
const DEFAULT_SCOPE =
  process.env.ROLLINGGO_OAUTH_SCOPE ||
  "openid email profile phone hotel:order:read hotel:order:book hotel:order:cancel";
const STATE_DIR =
  process.env.ROLLINGGO_DEBUG_DIR ||
  "/Users/sean/.gemini/antigravity/brain/a6bb8bec-c04c-4348-8531-0aa5d5a49d89/scratch/rollinggo-debug";

function parseArgs(argv) {
  const cmd = argv[2] || "status";
  const opts = {};
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i += 1;
      }
    }
  }
  return { cmd, opts };
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function writePrivateJson(filePath, data) {
  ensureStateDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function readJsonOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function futureDate(daysAhead) {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function clientSecretFor(node) {
  if (node === "cn" && process.env.ROLLINGGO_CLIENT_SECRET_CN) {
    return process.env.ROLLINGGO_CLIENT_SECRET_CN;
  }
  if (node === "ai" && process.env.ROLLINGGO_CLIENT_SECRET_AI) {
    return process.env.ROLLINGGO_CLIENT_SECRET_AI;
  }
  return process.env.ROLLINGGO_CLIENT_SECRET || "";
}

function generateAuthUrl(node) {
  const cfg = NODES[node];
  if (!cfg) throw new Error(`Unknown node "${node}". Use cn or ai.`);

  const state = `${node}_${crypto.randomBytes(20).toString("base64url")}`;
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");

  writePrivateJson(path.join(STATE_DIR, `pkce-${node}.json`), {
    node,
    state,
    codeVerifier,
    redirectUri: REDIRECT_URI,
    scope: DEFAULT_SCOPE,
    createdAt: new Date().toISOString(),
  });

  const url = new URL(`${cfg.apiBase}/oauth2/authorize`);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", DEFAULT_SCOPE);
  url.searchParams.set("resource", cfg.mcpUrl);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "consent");

  console.log(
    JSON.stringify(
      {
        node,
        label: cfg.label,
        state,
        authorize_url: url.toString(),
      },
      null,
      2
    )
  );
}

async function exchangeCallbackUrl(rawUrl) {
  if (!rawUrl) throw new Error("--url is required");
  const parsed = new URL(rawUrl.trim());
  const error = parsed.searchParams.get("error");
  if (error) {
    throw new Error(
      `OAuth callback error: ${error} (${parsed.searchParams.get("error_description") || ""})`
    );
  }
  const code = parsed.searchParams.get("code");
  const state = parsed.searchParams.get("state");
  if (!code || !state) {
    throw new Error("Callback URL must contain both code and state query parameters.");
  }

  let pkce = null;
  for (const node of ["cn", "ai"]) {
    const candidate = readJsonOrNull(path.join(STATE_DIR, `pkce-${node}.json`));
    if (candidate && candidate.state === state) {
      pkce = candidate;
      break;
    }
  }
  if (!pkce) {
    throw new Error(`No matching local PKCE state found for state="${state.slice(0, 12)}..."`);
  }

  const cfg = NODES[pkce.node];
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("client_id", CLIENT_ID);
  const secret = clientSecretFor(pkce.node);
  if (secret) form.set("client_secret", secret);
  form.set("code", code);
  form.set("redirect_uri", pkce.redirectUri);
  form.set("code_verifier", pkce.codeVerifier);

  const res = await fetch(`${cfg.apiBase}/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(
      `Token exchange failed (${res.status}): ${body.error || "unknown"} - ${body.error_description || JSON.stringify(body)}`
    );
  }

  const expiresIn = Number(body.expires_in) || null;
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

  let userinfo = null;
  try {
    const uiRes = await fetch(`${cfg.apiBase}/userinfo`, {
      headers: { Authorization: `Bearer ${body.access_token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (uiRes.ok) userinfo = await uiRes.json();
  } catch {
    // non-fatal
  }

  writePrivateJson(path.join(STATE_DIR, `token-${pkce.node}.json`), {
    node: pkce.node,
    tokenType: body.token_type || "Bearer",
    accessToken: body.access_token,
    refreshToken: body.refresh_token || null,
    expiresIn,
    expiresAt,
    scope: body.scope || pkce.scope,
    userinfo,
    savedAt: new Date().toISOString(),
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        node: pkce.node,
        label: cfg.label,
        expires_in: expiresIn,
        expires_at: expiresAt,
        has_refresh_token: Boolean(body.refresh_token),
        scope: body.scope || pkce.scope,
        userinfo: userinfo
          ? { sub: userinfo.sub || null, email: userinfo.email || null, name: userinfo.name || null }
          : null,
      },
      null,
      2
    )
  );
}

async function connectMcp(mcpUrl, accessToken) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  // Try Streamable HTTP first (MCP 2025-03-26+), then SSE fallback
  try {
    const client = new Client({ name: "bitvoya-rollinggo-probe", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers },
    });
    await client.connect(transport);
    return { client, transportType: "streamable-http" };
  } catch (streamErr) {
    const client = new Client({ name: "bitvoya-rollinggo-probe", version: "0.1.0" });
    const transport = new SSEClientTransport(new URL(mcpUrl), {
      requestInit: { headers },
      eventSourceInit: {
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: { ...(init?.headers || {}), ...headers },
          }),
      },
    });
    try {
      await client.connect(transport);
      return { client, transportType: "sse", streamHttpError: streamErr.message };
    } catch (sseErr) {
      throw new Error(
        `Both MCP transports failed. StreamableHTTP: ${streamErr.message} | SSE: ${sseErr.message}`
      );
    }
  }
}

function parseToolJson(result) {
  if (result?.structuredContent) return result.structuredContent;
  const textPart = (result?.content || []).find((p) => p.type === "text" && p.text);
  if (!textPart) return result;
  try {
    return JSON.parse(textPart.text);
  } catch {
    return { rawText: textPart.text.slice(0, 500) };
  }
}

async function probeNode(node, { withQuote = false, tokenOverride = null } = {}) {
  const cfg = NODES[node];
  if (!cfg) throw new Error(`Unknown node "${node}". Use cn or ai.`);
  const saved = readJsonOrNull(path.join(STATE_DIR, `token-${node}.json`));
  const accessToken = tokenOverride || saved?.accessToken;
  if (!accessToken) {
    throw new Error(`No token available for node "${node}". Run auth-url + exchange first.`);
  }

  const { client, transportType, streamHttpError } = await connectMcp(cfg.mcpUrl, accessToken);
  const report = {
    node,
    mcpUrl: cfg.mcpUrl,
    transportType,
    ...(streamHttpError ? { streamHttpFallbackReason: streamHttpError } : {}),
  };

  try {
    const listed = await client.listTools();
    report.tools = listed.tools.map((t) => ({
      name: t.name,
      description: (t.description || "").slice(0, 120),
      requiredInputs: t.inputSchema?.required || [],
    }));

    // 1. getHotelSearchTags
    const tagsRes = await client.callTool({ name: "getHotelSearchTags", arguments: {} });
    const tagsData = parseToolJson(tagsRes);
    report.getHotelSearchTags = {
      isError: Boolean(tagsRes.isError),
      success: tagsData?.success ?? null,
      tagCount: Array.isArray(tagsData?.tags) ? tagsData.tags.length : 0,
      sampleTags: Array.isArray(tagsData?.tags) ? tagsData.tags.slice(0, 5) : [],
    };

    // 2. searchHotels
    const checkInDate = futureDate(14);
    const checkOutDate = futureDate(15);
    const searchArgs = {
      ...cfg.sampleSearch,
      checkInParam: { checkInDate, stayNights: 1, adultCount: 2 },
    };
    const searchRes = await client.callTool({ name: "searchHotels", arguments: searchArgs });
    const searchData = parseToolJson(searchRes);
    const hotels = Array.isArray(searchData?.hotelInformationList)
      ? searchData.hotelInformationList
      : [];
    report.searchHotels = {
      isError: Boolean(searchRes.isError),
      success: searchData?.success ?? null,
      message: searchData?.message ?? null,
      count: hotels.length,
      sampleHotels: hotels.slice(0, 3).map((h) => ({
        hotelId: h.hotelId,
        name: h.name,
        nameEn: h.nameEn,
        starRating: h.starRating,
        distanceInMeters: h.distanceInMeters,
        price: h.price,
        hasImage: Boolean(h.imageUrl),
        bookingUrlHost: h.bookingUrl ? new URL(h.bookingUrl).host : null,
      })),
    };

    // 3. getHotelDetail on first hotel with price (or first hotel)
    const targetHotel = hotels.find((h) => h.price?.hasPrice) || hotels[0];
    if (targetHotel?.hotelId) {
      const detailRes = await client.callTool({
        name: "getHotelDetail",
        arguments: {
          hotelId: targetHotel.hotelId,
          dateParam: { checkInDate, checkOutDate },
          occupancyParam: { roomCount: 1, adultCount: 2, childCount: 0 },
          localeParam: { countryCode: cfg.sampleSearch.countryCode, currency: node === "cn" ? "CNY" : "USD" },
        },
      });
      const detailData = parseToolJson(detailRes);
      const plans = Array.isArray(detailData?.roomRatePlans) ? detailData.roomRatePlans : [];
      report.getHotelDetail = {
        isError: Boolean(detailRes.isError),
        success: detailData?.success ?? null,
        hotelId: detailData?.hotelId ?? targetHotel.hotelId,
        name: detailData?.name ?? null,
        planCount: plans.length,
        samplePlan: plans[0]
          ? {
              roomName: plans[0].roomName,
              roomNameCn: plans[0].roomNameCn,
              hasRatePlanId: Boolean(plans[0].ratePlanId),
              averagePrice: plans[0].averagePrice,
              currency: plans[0].currency,
              mealAmount: plans[0].mealAmount,
              cancelPolicy: plans[0].cancelPolicy,
              roomInfo: plans[0].roomInfo || null,
            }
          : null,
      };

      // 4. Optional non-binding hotelPriceConfirm (30-min lock quote; creates NO booking)
      if (withQuote && plans[0]?.ratePlanId) {
        const confirmRes = await client.callTool({
          name: "hotelPriceConfirm",
          arguments: {
            hotelID: detailData.hotelId ?? targetHotel.hotelId,
            ratePlanID: plans[0].ratePlanId,
            numOfRooms: 1,
            dateParam: { checkInDate, checkOutDate },
            occupancyDetails: [{ adultCount: 2, childCount: 0 }],
          },
        });
        const confirmData = parseToolJson(confirmRes);
        report.hotelPriceConfirm = {
          isError: Boolean(confirmRes.isError),
          success: confirmData?.success ?? null,
          message: confirmData?.message ?? null,
          hasReferenceNo: Boolean(confirmData?.referenceNo),
          totalPrice: confirmData?.totalPrice ?? null,
          currency: confirmData?.currency ?? null,
        };
      }
    }

    // 5. searchHotelOrders (read-only)
    const ordersRes = await client.callTool({
      name: "searchHotelOrders",
      arguments: { status: "ALL" },
    });
    const ordersData = parseToolJson(ordersRes);
    report.searchHotelOrders = {
      isError: Boolean(ordersRes.isError),
      success: ordersData?.success ?? null,
      message: ordersData?.message ?? null,
      orderCount: Array.isArray(ordersData?.orderList) ? ordersData.orderList.length : 0,
    };
  } finally {
    await client.close().catch(() => undefined);
  }

  console.log(JSON.stringify(report, null, 2));
}

function showStatus() {
  const out = {};
  for (const node of ["cn", "ai"]) {
    const tok = readJsonOrNull(path.join(STATE_DIR, `token-${node}.json`));
    out[node] = tok
      ? {
          connected: true,
          expires_at: tok.expiresAt,
          has_refresh_token: Boolean(tok.refreshToken),
          scope: tok.scope,
          account_email: tok.userinfo?.email || null,
          saved_at: tok.savedAt,
        }
      : { connected: false };
  }
  console.log(JSON.stringify(out, null, 2));
}

const { cmd, opts } = parseArgs(process.argv);
try {
  if (cmd === "auth-url") {
    generateAuthUrl(opts.node || "cn");
  } else if (cmd === "exchange") {
    await exchangeCallbackUrl(opts.url);
  } else if (cmd === "probe") {
    await probeNode(opts.node || "cn", { withQuote: Boolean(opts["with-quote"]) });
  } else if (cmd === "status") {
    showStatus();
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} catch (err) {
  console.error("ERROR:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
