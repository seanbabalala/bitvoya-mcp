import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const DEFAULT_MCP_URLS = {
  cn: "https://mcp.rollinggo.cn/mcp/hotel",
  ai: "https://mcp.rollinggo.ai/mcp/hotel",
};

const DEFAULT_BOOKING_HOSTS = {
  cn: "rollinggo.cn",
  ai: "rollinggo.ai",
};

const FALLBACK_TO_CNY = {
  CNY: 1,
  USD: 7.25,
  HKD: 0.93,
  EUR: 7.85,
  GBP: 9.2,
  JPY: 0.048,
  KRW: 0.0052,
  SGD: 5.4,
  THB: 0.21,
  TWD: 0.225,
  MOP: 0.9,
  AUD: 4.75,
  CAD: 5.2,
  NZD: 4.3,
  MYR: 1.63,
  AED: 1.97,
  SAR: 1.93,
  IDR: 0.00045,
  PHP: 0.125,
  VND: 0.000285,
};

const SUPPORTED_CURRENCIES = new Set([
  "CNY", "USD", "EUR", "HKD", "JPY", "IDR", "SGD", "GBP", "THB", "AED",
  "SAR", "KRW", "PHP", "MYR", "VND", "NOK", "BRL", "MXN", "TWD", "MOP",
  "AUD", "CAD", "NZD", "BHD", "TRY",
]);

const PLACE_TYPE_MAP = {
  city: "city",
  "城市": "city",
  airport: "airport",
  "机场": "airport",
  point_of_interest: "point_of_interest",
  poi: "point_of_interest",
  landmark: "point_of_interest",
  attraction: "point_of_interest",
  "景点": "point_of_interest",
  train_station: "train_station",
  "火车站": "train_station",
  "高铁站": "train_station",
  subway_station: "subway_station",
  metro: "subway_station",
  "地铁站": "subway_station",
  hotel: "hotel",
  "酒店": "hotel",
  "district/county": "district/county",
  district: "district/county",
  county: "district/county",
  "区/县": "district/county",
  "detailed address": "detailed address",
  address: "detailed address",
  "详细地址": "detailed address",
};

export function isRollingGoHotelId(value) {
  return typeof value === "string" && /^rg[-:_]\d+$/i.test(value.trim());
}

export function parseRollingGoHotelId(value) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return { numericId: value, prefixedId: `rg-${value}` };
  }
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const match = raw.match(/^(?:rg[-:_])?(\d+)$/i);
  if (!match) return null;
  const numericId = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;
  return { numericId, prefixedId: `rg-${numericId}` };
}

export function normalizeRollingGoLanguage(lang) {
  const normalized = String(lang || "").trim().toLowerCase();
  if (normalized.startsWith("zh")) return "ZH";
  if (normalized.startsWith("ja")) return "JA";
  return "EN";
}

export function normalizeRollingGoCurrency(currency, fallback = "CNY") {
  const upper = String(currency || "").trim().toUpperCase();
  if (SUPPORTED_CURRENCIES.has(upper)) return upper;
  return SUPPORTED_CURRENCIES.has(fallback) ? fallback : "CNY";
}

export function normalizeRollingGoPlaceType(placeType) {
  const key = String(placeType || "").trim().toLowerCase();
  return PLACE_TYPE_MAP[key] || PLACE_TYPE_MAP[String(placeType || "").trim()] || "city";
}

export function stripHtmlTags(raw, maxLength = 600) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const cleaned = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

export function computeNights(checkin, checkout) {
  if (!checkin || !checkout) return 1;
  const start = Date.parse(`${checkin}T00:00:00Z`);
  const end = Date.parse(`${checkout}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 1;
  return Math.max(1, Math.min(28, Math.round((end - start) / 86_400_000)));
}

export function convertAmountToCny(amount, currency, fxRates = FALLBACK_TO_CNY) {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const cur = String(currency || "CNY").trim().toUpperCase();
  if (cur === "CNY") return Math.round(numeric * 100) / 100;
  const rate = Number(fxRates?.[cur] ?? FALLBACK_TO_CNY[cur]);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(numeric * rate * 100) / 100;
}

export function ensureBookingUrlAttribution(rawUrl, fallback = {}) {
  const clientId = String(fallback.clientId || "SYC3640").trim() || "SYC3640";
  const node = fallback.node === "cn" ? "cn" : "ai";
  let url;
  try {
    if (typeof rawUrl === "string" && rawUrl.trim()) {
      url = new URL(rawUrl.trim());
    }
  } catch {
    url = null;
  }

  if (!url) {
    const parsedId = parseRollingGoHotelId(fallback.hotelId);
    if (!parsedId) return null;
    url = new URL(`https://${DEFAULT_BOOKING_HOSTS[node]}/pages/hotel/detail/index`);
    url.searchParams.set("id", String(parsedId.numericId));
    if (fallback.checkin) url.searchParams.set("checkInDate", fallback.checkin);
    if (fallback.checkout) url.searchParams.set("checkOutDate", fallback.checkout);
    if (fallback.roomCount) url.searchParams.set("roomCount", String(fallback.roomCount));
    if (fallback.adults) url.searchParams.set("adultCount", String(fallback.adults));
    url.searchParams.set("childCount", String(fallback.children ?? 0));
  }

  if (!url.searchParams.get("utm_source")) {
    url.searchParams.set("utm_source", clientId);
  }
  return url.toString();
}

function isPlanRefundable(plan) {
  if (plan?.cancelable === true) return true;
  if (plan?.cancelable === false) return false;
  const text = String(plan?.cancelPolicy || "").toLowerCase();
  if (!text) return false;
  if (/(不可|non[\s-]*refundable|no free cancel|无法免费取消)/i.test(text)) return false;
  return /(免费取消|free cancel)/i.test(text);
}

function isPlanWithBreakfast(plan) {
  const meals = Number(plan?.mealAmount);
  if (Number.isFinite(meals) && meals > 0) return true;
  const text = String(plan?.mealTypeStr || "").toLowerCase();
  if (!text) return false;
  if (/(不含|无早|room only|no breakfast)/i.test(text)) return false;
  return /(含早|早餐|双早|breakfast)/i.test(text);
}

function normalizeRatePlan(plan, { nights, roomCount, fxRates }) {
  const avgPrice = Number(plan?.averagePrice);
  const currency = String(plan?.currency || "USD").trim().toUpperCase();
  const validPrice = Number.isFinite(avgPrice) && avgPrice > 0 ? Math.round(avgPrice * 100) / 100 : null;
  const totalAmount =
    validPrice !== null ? Math.round(validPrice * nights * roomCount * 100) / 100 : null;
  const nightlyCny = validPrice !== null ? convertAmountToCny(validPrice, currency, fxRates) : null;
  const totalCny = totalAmount !== null ? convertAmountToCny(totalAmount, currency, fxRates) : null;
  const breakfast = isPlanWithBreakfast(plan);
  const refundable = isPlanRefundable(plan);

  return {
    rate_plan_id: String(plan?.ratePlanId || "").trim() || null,
    rate_plan_name: String(plan?.ratePlanName || "").trim() || null,
    room_name: String(plan?.roomNameCn || plan?.roomName || "").trim() || "Standard Room",
    room_name_en: String(plan?.roomName || "").trim() || null,
    bed_type: String(plan?.bedTypeDescription || "").trim() || null,
    nightly_price: validPrice,
    total_price: totalAmount,
    currency,
    nightly_cny: nightlyCny,
    total_cny: totalCny,
    meal_amount: Number.isFinite(Number(plan?.mealAmount)) ? Number(plan.mealAmount) : 0,
    meal_description: String(plan?.mealTypeStr || "").trim() || null,
    breakfast_included: breakfast,
    free_cancellation: refundable,
    cancel_policy: String(plan?.cancelPolicy || "").trim() || null,
    is_on_request: Boolean(plan?.isOnRequest),
    room_info: plan?.roomInfo
      ? {
          has_wifi: typeof plan.roomInfo.hasWifi === "boolean" ? plan.roomInfo.hasWifi : null,
          has_window: typeof plan.roomInfo.hasWindow === "boolean" ? plan.roomInfo.hasWindow : null,
          max_occupancy: Number.isFinite(Number(plan.roomInfo.maxOccupancy))
            ? Number(plan.roomInfo.maxOccupancy)
            : null,
          size_sqm: plan.roomInfo.size ? String(plan.roomInfo.size).trim() : null,
          smoking: plan.roomInfo.smoking ? String(plan.roomInfo.smoking).trim() : null,
          image_url:
            typeof plan.roomInfo.images === "string" && /^https?:\/\//i.test(plan.roomInfo.images.trim())
              ? plan.roomInfo.images.trim()
              : null,
        }
      : null,
  };
}

function compareByPrice(a, b) {
  const aVal = a.total_cny ?? a.total_price ?? Number.POSITIVE_INFINITY;
  const bVal = b.total_cny ?? b.total_price ?? Number.POSITIVE_INFINITY;
  return aVal - bVal;
}

/**
 * RollingGo getHotelDetail frequently returns 400-1,600+ raw rate plans for a single hotel.
 * Group by room type and keep up to `rateLimitPerRoom` representative offers per room
 * (cheapest, with breakfast, free cancellation, breakfast+free cancellation) so LLM context stays tight.
 */
export function compactRoomRatePlans(
  rawPlans,
  { nights = 1, roomCount = 1, roomLimit = 8, rateLimitPerRoom = 3, fxRates = FALLBACK_TO_CNY } = {}
) {
  const list = Array.isArray(rawPlans) ? rawPlans : [];
  const normalized = list
    .map((plan) => normalizeRatePlan(plan, { nights, roomCount, fxRates }))
    .filter((plan) => plan.rate_plan_id && plan.total_price !== null);

  const grouped = new Map();
  for (const plan of normalized) {
    const key = plan.room_name.toLowerCase();
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = {
        room_name: plan.room_name,
        room_name_en: plan.room_name_en,
        bed_type: plan.bed_type,
        room_info: plan.room_info,
        allPlans: [],
      };
      grouped.set(key, bucket);
    }
    if (!bucket.room_info?.image_url && plan.room_info?.image_url) {
      bucket.room_info = plan.room_info;
    }
    bucket.allPlans.push(plan);
  }

  const rooms = [];
  const allPicks = [];

  for (const bucket of grouped.values()) {
    bucket.allPlans.sort(compareByPrice);
    const chosen = [];
    const seenIds = new Set();
    const pickFirst = (predicate, label) => {
      const hit = bucket.allPlans.find(predicate);
      if (!hit) return;
      if (seenIds.has(hit.rate_plan_id)) {
        const existing = chosen.find((item) => item.rate_plan_id === hit.rate_plan_id);
        if (existing && !existing.labels.includes(label)) existing.labels.push(label);
        return;
      }
      if (chosen.length >= rateLimitPerRoom) return;
      seenIds.add(hit.rate_plan_id);
      const { room_info: _ignored, ...rateFields } = hit;
      chosen.push({ ...rateFields, labels: [label] });
    };

    pickFirst(() => true, "lowest");
    pickFirst((p) => p.breakfast_included, "with_breakfast");
    pickFirst((p) => p.free_cancellation, "free_cancellation");
    pickFirst((p) => p.breakfast_included && p.free_cancellation, "breakfast_and_flexible");

    if (chosen.length > 0) {
      rooms.push({
        room_name: bucket.room_name,
        room_name_en: bucket.room_name_en,
        bed_type: bucket.bed_type,
        room_info: bucket.room_info,
        total_raw_plans_in_room: bucket.allPlans.length,
        lowest_total_price: chosen[0].total_price,
        lowest_total_cny: chosen[0].total_cny,
        currency: chosen[0].currency,
        rates: chosen,
      });
      allPicks.push(...bucket.allPlans);
    }
  }

  rooms.sort((a, b) => (a.lowest_total_cny ?? a.lowest_total_price) - (b.lowest_total_cny ?? b.lowest_total_price));
  allPicks.sort(compareByPrice);

  const pickSummary = (plan) => {
    if (!plan) return null;
    return {
      rate_plan_id: plan.rate_plan_id,
      room_name: plan.room_name,
      room_name_en: plan.room_name_en,
      rate_plan_name: plan.rate_plan_name,
      nightly_price: plan.nightly_price,
      total_price: plan.total_price,
      currency: plan.currency,
      nightly_cny: plan.nightly_cny,
      total_cny: plan.total_cny,
      breakfast_included: plan.breakfast_included,
      meal_description: plan.meal_description,
      free_cancellation: plan.free_cancellation,
      cancel_policy: plan.cancel_policy,
      room_info: plan.room_info,
    };
  };

  return {
    raw_plan_count: list.length,
    total_room_groups: rooms.length,
    returned_room_count: Math.min(rooms.length, roomLimit),
    rooms: rooms.slice(0, roomLimit),
    highlights: {
      cheapest: pickSummary(allPicks[0] ?? null),
      with_breakfast: pickSummary(allPicks.find((p) => p.breakfast_included) ?? null),
      flexible: pickSummary(allPicks.find((p) => p.free_cancellation) ?? null),
    },
  };
}

/**
 * Normalize RollingGo hotelPriceConfirm output and strip platform-account guestProfile PII.
 */
export function sanitizePriceConfirmPayload(raw, fxRates = FALLBACK_TO_CNY) {
  const details = raw?.priceDetailsInfo && typeof raw.priceDetailsInfo === "object"
    ? raw.priceDetailsInfo
    : null;
  const firstHotel = Array.isArray(details?.hotelList) ? details.hotelList[0] : null;

  const referenceNo =
    String(details?.referenceNo ?? raw?.referenceNo ?? "").trim() || null;
  const totalPriceRaw = firstHotel?.totalPrice ?? details?.totalPrice ?? raw?.totalPrice;
  const totalPrice = Number.isFinite(Number(totalPriceRaw)) ? Number(totalPriceRaw) : null;
  const currency = String(
    firstHotel?.currency ?? details?.currency ?? raw?.currency ?? "USD"
  ).trim().toUpperCase();

  return {
    success: Boolean(raw?.success && referenceNo),
    message: String(raw?.message || "").trim() || null,
    reference_no: referenceNo,
    valid_minutes: referenceNo ? 30 : 0,
    hotel_id: details?.hotelID ? `rg-${details.hotelID}` : null,
    hotel_name: firstHotel?.hotelName || null,
    room_name: firstHotel?.roomNameCn || firstHotel?.roomName || null,
    room_name_en: firstHotel?.roomName || null,
    bed_type: firstHotel?.bedTypeStr || null,
    check_in: details?.checkInDate ? String(details.checkInDate).slice(0, 10) : null,
    check_out: details?.checkOutDate ? String(details.checkOutDate).slice(0, 10) : null,
    num_of_rooms: Number.isFinite(Number(details?.numOfRooms)) ? Number(details.numOfRooms) : 1,
    total_price: totalPrice,
    currency,
    total_cny: totalPrice !== null ? convertAmountToCny(totalPrice, currency, fxRates) : null,
    cancel_policy: firstHotel?.cancelPolicy || null,
    is_on_request: Boolean(firstHotel?.isOnRequest),
    confirmed_at: details?.priceConfirmTime || null,
  };
}

function parseMcpToolResponse(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const textPart = (Array.isArray(result?.content) ? result.content : []).find(
    (part) => part?.type === "text" && typeof part.text === "string"
  );
  if (!textPart) return null;
  try {
    return JSON.parse(textPart.text);
  } catch {
    return { success: false, message: textPart.text.slice(0, 400) };
  }
}

export class RollingGoUnavailableError extends Error {
  constructor(message, code = "rollinggo_unavailable") {
    super(message);
    this.name = "RollingGoUnavailableError";
    this.code = code;
  }
}

export function createRollingGoClient(config, deps = {}) {
  const rgConfig = config?.rollingGo || {};
  const apiConfig = config?.api || {};
  const fetchImpl = deps.fetchImpl || fetch;
  const connectMcpImpl = deps.connectMcpImpl || null;

  let cachedToken = null;
  let cachedFx = null;
  let cachedTags = null;

  const node = rgConfig.node === "cn" ? "cn" : "ai";
  const tokenCacheTtlMs = Number(rgConfig.tokenCacheTtlMs) || 300_000;

  async function fetchToken({ forceRefresh = false } = {}) {
    if (rgConfig.enabled === false) {
      throw new RollingGoUnavailableError("RollingGo upstream integration is disabled.", "rollinggo_disabled");
    }

    const now = Date.now();
    if (!forceRefresh && cachedToken && cachedToken.fetchedAt + tokenCacheTtlMs > now) {
      if (!cachedToken.expiresAtMs || cachedToken.expiresAtMs - now > 60_000) {
        return cachedToken;
      }
    }

    // Local dev/testing token file override
    if (rgConfig.tokenFile && fs.existsSync(rgConfig.tokenFile)) {
      const parsed = JSON.parse(fs.readFileSync(rgConfig.tokenFile, "utf8"));
      if (!parsed?.accessToken) {
        throw new RollingGoUnavailableError("RollingGo local token file missing accessToken.", "rollinggo_token_missing");
      }
      const expiresAtMs = parsed.expiresAt ? Date.parse(parsed.expiresAt) : null;
      cachedToken = {
        accessToken: parsed.accessToken,
        mcpUrl: parsed.mcpUrl || DEFAULT_MCP_URLS[parsed.node || node] || DEFAULT_MCP_URLS.ai,
        node: parsed.node || node,
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
        fetchedAt: now,
      };
      return cachedToken;
    }

    const baseUrl = String(apiConfig.baseUrl || "").replace(/\/+$/, "");
    if (!baseUrl || !apiConfig.rateKey) {
      throw new RollingGoUnavailableError(
        "RollingGo token service is not configured (missing BITVOYA_API_BASE_URL or BITVOYA_API_RATE_KEY).",
        "rollinggo_not_configured"
      );
    }

    let response;
    try {
      response = await fetchImpl(`${baseUrl}/internal/rollinggo/token?node=${encodeURIComponent(node)}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "x-bitvoya-rate-key": apiConfig.rateKey,
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      throw new RollingGoUnavailableError(
        `Failed to reach Bitvoya RollingGo token endpoint: ${error instanceof Error ? error.message : String(error)}`,
        "rollinggo_token_fetch_failed"
      );
    }

    const body = await response.json().catch(() => ({}));
    const tokenData = body?.data;
    if (!response.ok || !tokenData?.access_token) {
      throw new RollingGoUnavailableError(
        body?.message || `RollingGo token unavailable (HTTP ${response.status}).`,
        body?.error || "rollinggo_token_unavailable"
      );
    }

    const expiresAtMs = tokenData.expires_at ? Date.parse(tokenData.expires_at) : null;
    cachedToken = {
      accessToken: tokenData.access_token,
      mcpUrl: tokenData.mcp_url || DEFAULT_MCP_URLS[node],
      node: tokenData.node || node,
      expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
      fetchedAt: now,
    };
    return cachedToken;
  }

  async function getFxRatesToCny() {
    const now = Date.now();
    if (cachedFx && cachedFx.fetchedAt + 6 * 3_600_000 > now) {
      return cachedFx.rates;
    }
    const rates = { ...FALLBACK_TO_CNY };
    const baseUrl = String(apiConfig.baseUrl || "").replace(/\/+$/, "");
    if (baseUrl) {
      try {
        const res = await fetchImpl(`${baseUrl}/exchange-rate`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(4_000),
        });
        if (res.ok) {
          const payload = await res.json().catch(() => null);
          const map = payload?.data?.rates || payload?.data || payload?.rates;
          if (map && typeof map === "object") {
            // Bitvoya /api/exchange-rate returns CNY -> target currency (e.g. USD: 0.138)
            for (const [code, val] of Object.entries(map)) {
              const upper = String(code).toUpperCase();
              const num = Number(val);
              if (upper === "CNY") {
                rates.CNY = 1;
              } else if (Number.isFinite(num) && num > 0) {
                // If USD rate is < 1 (CNY->USD ~0.138), invert to get currency->CNY (~7.25)
                if (upper === "USD" && num < 1) {
                  rates[upper] = 1 / num;
                } else if (upper === "USD" && num > 1) {
                  rates[upper] = num;
                } else if (map.USD && Number(map.USD) < 1) {
                  rates[upper] = 1 / num;
                } else {
                  rates[upper] = num;
                }
              }
            }
          }
        }
      } catch {
        // Keep static fallback FX rates
      }
    }
    cachedFx = { rates, fetchedAt: now };
    return rates;
  }

  async function callUpstreamTool(toolName, args, { timeoutMs = 20_000 } = {}) {
    const runOnce = async (forceRefresh) => {
      const tok = await fetchToken({ forceRefresh });
      if (connectMcpImpl) {
        return connectMcpImpl({ mcpUrl: tok.mcpUrl, accessToken: tok.accessToken, toolName, args, timeoutMs });
      }
      const client = new Client({ name: "bitvoya-mcp-rollinggo", version: "0.4.0" });
      const transport = new StreamableHTTPClientTransport(new URL(tok.mcpUrl), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${tok.accessToken}`,
          },
          signal: AbortSignal.timeout(timeoutMs),
        },
      });
      await client.connect(transport);
      try {
        const result = await client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: timeoutMs }
        );
        return { raw: parseMcpToolResponse(result), isError: Boolean(result?.isError), node: tok.node };
      } finally {
        await client.close().catch(() => undefined);
      }
    };

    try {
      return await runOnce(false);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/401|invalid_token|unauthorized/i.test(msg)) {
        cachedToken = null;
        return await runOnce(true);
      }
      throw error;
    }
  }

  return {
    getNode: () => node,
    getClientId: () => String(rgConfig.clientId || "SYC3640"),
    getBookingMode: () => rgConfig.bookingMode || "redirect_url",
    getFxRatesToCny,

    async getSearchTags() {
      const now = Date.now();
      if (cachedTags && cachedTags.fetchedAt + 6 * 3_600_000 > now) {
        return cachedTags.data;
      }
      const { raw } = await callUpstreamTool("getHotelSearchTags", {}, { timeoutMs: 10_000 });
      cachedTags = { data: raw, fetchedAt: now };
      return raw;
    },

    async searchHotels(args) {
      const timeoutMs = Number(rgConfig.searchTimeoutMs) || 18_000;
      const { raw, isError, node: activeNode } = await callUpstreamTool("searchHotels", args, { timeoutMs });
      return { raw, isError, node: activeNode };
    },

    async getHotelStaticInfo(args) {
      const timeoutMs = Number(rgConfig.searchTimeoutMs) || 18_000;
      const { raw, isError, node: activeNode } = await callUpstreamTool("getHotelStaticInfo", args, { timeoutMs });
      return { raw, isError, node: activeNode };
    },

    async getHotelDetail(args) {
      const timeoutMs = Number(rgConfig.detailTimeoutMs) || 25_000;
      const { raw, isError, node: activeNode } = await callUpstreamTool("getHotelDetail", args, { timeoutMs });
      return { raw, isError, node: activeNode };
    },

    async priceConfirm(args) {
      const timeoutMs = Number(rgConfig.detailTimeoutMs) || 25_000;
      const { raw, isError, node: activeNode } = await callUpstreamTool("hotelPriceConfirm", args, { timeoutMs });
      return { raw, isError, node: activeNode };
    },

    async createBookingWithPaymentUrl(args) {
      const timeoutMs = Number(rgConfig.detailTimeoutMs) || 25_000;
      const { raw, isError, node: activeNode } = await callUpstreamTool(
        "createHotelBookingWithPaymentURL",
        args,
        { timeoutMs }
      );
      return { raw, isError, node: activeNode };
    },
  };
}
