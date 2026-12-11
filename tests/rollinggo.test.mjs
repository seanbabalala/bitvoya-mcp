import assert from "node:assert/strict";
import test from "node:test";
import { evaluateToolAuthorization, MCP_SCOPE } from "../src/authz.mjs";
import {
  compactRoomRatePlans,
  createRollingGoClient,
  ensureBookingUrlAttribution,
  parseRollingGoHotelId,
  sanitizePriceConfirmPayload,
} from "../src/rollinggo-client.mjs";
import {
  createGlobalBookingHandoff,
  getGlobalHotelDetail,
  quoteGlobalHotelRate,
  searchGlobalHotels,
} from "../src/tools/rollinggo.mjs";

test("parseRollingGoHotelId normalizes rg- prefixed, legacy rg:/rg_ and numeric hotel IDs", () => {
  assert.deepEqual(parseRollingGoHotelId("rg-537"), { numericId: 537, prefixedId: "rg-537" });
  assert.deepEqual(parseRollingGoHotelId("rg:537"), { numericId: 537, prefixedId: "rg-537" });
  assert.deepEqual(parseRollingGoHotelId("RG_2321793"), { numericId: 2321793, prefixedId: "rg-2321793" });
  assert.deepEqual(parseRollingGoHotelId(123640), { numericId: 123640, prefixedId: "rg-123640" });
  assert.equal(parseRollingGoHotelId("abc"), null);
  assert.equal(parseRollingGoHotelId(""), null);
});

test("compactRoomRatePlans compresses 1,500+ raw plans into bounded room groups with highlights and CNY conversion", () => {
  const rawPlans = [];
  for (let roomIdx = 1; roomIdx <= 20; roomIdx += 1) {
    for (let planIdx = 1; planIdx <= 80; planIdx += 1) {
      rawPlans.push({
        roomName: `Room Type ${roomIdx}`,
        roomNameCn: `房型 ${roomIdx}`,
        ratePlanId: `rp_${roomIdx}_${planIdx}`,
        ratePlanName: `Plan ${planIdx}`,
        averagePrice: 100 + roomIdx * 10 + planIdx,
        currency: "USD",
        mealAmount: planIdx % 3 === 0 ? 2 : 0,
        mealTypeStr: planIdx % 3 === 0 ? "含早餐" : "不含早餐",
        cancelPolicy: planIdx % 4 === 0 ? "免费取消截止至 2026-12-20" : "不可免费取消",
        cancelable: planIdx % 4 === 0,
        roomInfo: {
          hasWifi: true,
          hasWindow: true,
          maxOccupancy: 2,
          size: "32",
          smoking: "不可吸烟",
          images: "https://image-cdn.rollinggo.cn/v2/test.jpg",
        },
      });
    }
  }

  const compacted = compactRoomRatePlans(rawPlans, {
    nights: 2,
    roomCount: 1,
    roomLimit: 6,
    rateLimitPerRoom: 3,
    fxRates: { CNY: 1, USD: 7.2 },
  });

  assert.equal(compacted.raw_plan_count, 1600);
  assert.equal(compacted.total_room_groups, 20);
  assert.equal(compacted.returned_room_count, 6);
  assert.equal(compacted.rooms.length, 6);
  assert.ok(compacted.rooms.every((r) => r.rates.length <= 3));
  assert.equal(compacted.highlights.cheapest.currency, "USD");
  assert.equal(compacted.highlights.cheapest.total_price, 222);
  assert.equal(compacted.highlights.cheapest.total_cny, 1598.4);
  assert.equal(compacted.highlights.with_breakfast.breakfast_included, true);
  assert.equal(compacted.highlights.flexible.free_cancellation, true);
});

test("sanitizePriceConfirmPayload parses nested priceDetailsInfo and strips platform guestProfile PII", () => {
  const raw = {
    success: true,
    message: "Price confirm success",
    priceDetailsInfo: {
      referenceNo: "19585452719",
      checkInDate: "2026-12-25 00:00:00",
      checkOutDate: "2026-12-26 00:00:00",
      hotelID: 537,
      numOfRooms: 1,
      hotelList: [
        {
          hotelName: "新宿华盛顿主酒店",
          roomName: "Economy Double Room",
          roomNameCn: "经济双人房",
          totalPrice: 193.71,
          currency: "USD",
          cancelPolicy: "免费取消截止至 2026-12-21",
          bedTypeStr: "1 Double",
          isOnRequest: false,
        },
      ],
      priceConfirmTime: "2026-12-11T16:29:32.992",
    },
    guestProfile: {
      contactDefault: { type: "email", value: "platform-internal-secret@example.com" },
    },
    note: "Contact information is automatically populated based on platform-internal-secret@example.com",
  };

  const clean = sanitizePriceConfirmPayload(raw, { CNY: 1, USD: 7.2 });
  assert.equal(clean.success, true);
  assert.equal(clean.reference_no, "19585452719");
  assert.equal(clean.hotel_id, "rg-537");
  assert.equal(clean.total_price, 193.71);
  assert.equal(clean.currency, "USD");
  assert.ok(clean.total_cny > 1300);
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes("platform-internal-secret@example.com"));
  assert.ok(!serialized.includes("guestProfile"));
});

test("ensureBookingUrlAttribution preserves or appends utm_source=SYC3640", () => {
  const built = ensureBookingUrlAttribution(null, {
    hotelId: 123640,
    node: "ai",
    checkin: "2026-12-25",
    checkout: "2026-12-26",
    adults: 2,
    roomCount: 1,
    clientId: "SYC3640",
  });
  assert.ok(built.includes("utm_source=SYC3640"));
  assert.ok(built.includes("id=123640"));
  assert.ok(built.includes("checkInDate=2026-12-25"));
});

test("quoteGlobalHotelRate automatically populates occupancyDetails[].roomNum and handoff defaults to bitvoya_native", async () => {
  let capturedConfirmArgs = null;
  const mockClient = {
    getNode: () => "ai",
    getClientId: () => "SYC3640",
    getBookingMode: () => "redirect_url",
    getFxRatesToCny: async () => ({ CNY: 1, USD: 7.2 }),
    priceConfirm: async (args) => {
      capturedConfirmArgs = args;
      return {
        node: "ai",
        isError: false,
        raw: {
          success: true,
          message: "Price confirm success",
          priceDetailsInfo: {
            referenceNo: "REF_999",
            hotelID: 537,
            checkInDate: "2026-12-25 00:00:00",
            checkOutDate: "2026-12-26 00:00:00",
            numOfRooms: 2,
            hotelList: [{ hotelName: "Test Hotel", roomName: "King", totalPrice: 300, currency: "USD" }],
          },
        },
      };
    },
  };

  const quoteRes = await quoteGlobalHotelRate(mockClient, {
    hotel_id: "rg:537",
    rate_plan_id: "rp_1",
    checkin: "2026-12-25",
    checkout: "2026-12-26",
    room_count: 2,
    adult_num: 2,
  });

  assert.equal(quoteRes.status, "ok");
  assert.deepEqual(
    capturedConfirmArgs.occupancyDetails.map((d) => d.roomNum),
    [1, 2]
  );

  const handoffRes = await createGlobalBookingHandoff(
    mockClient,
    { rollingGo: { bookingMode: "redirect_url" } },
    { hotel_id: "rg-537", checkin: "2026-12-25", checkout: "2026-12-26", reference_no: "REF_999" }
  );
  assert.equal(handoffRes.status, "ok");
  assert.equal(handoffRes.data.mode, "bitvoya_native");
  assert.ok(handoffRes.data.checkout_url.startsWith("https://www.bitvoya.com/hotel/rg-537"));
  assert.ok(!handoffRes.data.checkout_url.includes("rollinggo.ai"));
});

test("RollingGo tools enforce discovery scopes cleanly for concierge and partner agents", () => {
  const discoveryPrincipal = {
    account_id: "1",
    actor_type: "bitvoya_managed_agent",
    scopes: [MCP_SCOPE.INVENTORY_READ, MCP_SCOPE.GROUNDING_READ],
  };
  assert.equal(evaluateToolAuthorization(discoveryPrincipal, "search_global_hotels").allowed, true);
  assert.equal(evaluateToolAuthorization(discoveryPrincipal, "get_global_hotel_detail").allowed, true);
  assert.equal(evaluateToolAuthorization(discoveryPrincipal, "quote_global_hotel_rate").allowed, true);
  assert.equal(evaluateToolAuthorization(discoveryPrincipal, "create_global_booking_handoff").allowed, false);
});

test("createRollingGoClient retries once after refreshing token on 401", async () => {
  let tokenCallCount = 0;
  let mcpCallCount = 0;
  const client = createRollingGoClient(
    {
      api: { baseUrl: "http://127.0.0.1:3102/api", rateKey: "secret-key" },
      rollingGo: { enabled: true, node: "ai", tokenCacheTtlMs: 300_000, clientId: "SYC3640" },
    },
    {
      fetchImpl: async (url) => {
        if (String(url).includes("/internal/rollinggo/token")) {
          tokenCallCount += 1;
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                node: "ai",
                access_token: `tok_${tokenCallCount}`,
                mcp_url: "https://mcp.rollinggo.ai/mcp/hotel",
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ success: true, data: { USD: 0.138 } }), { status: 200 });
      },
      connectMcpImpl: async ({ accessToken }) => {
        mcpCallCount += 1;
        if (mcpCallCount === 1) {
          throw new Error("HTTP 401 invalid_token");
        }
        assert.equal(accessToken, "tok_2");
        return {
          node: "ai",
          isError: false,
          raw: {
            success: true,
            hotelInformationList: [
              {
                hotelId: 2321793,
                name: "上海浦东机场假日酒店",
                nameEn: "Holiday Inn SHANGHAI PUDONG AIRPORT by IHG",
                starRating: 4,
                distanceInMeters: 542,
                price: { hasPrice: true, lowestPrice: 860, currency: "CNY" },
                bookingUrl: "https://rollinggo.ai/pages/hotel/detail/index?id=2321793&utm_source=SYC3640",
              },
            ],
          },
        };
      },
    }
  );

  const searchRes = await searchGlobalHotels(client, {
    place: "上海浦东国际机场",
    place_type: "airport",
    language: "zh-CN",
    currency: "CNY",
  });
  assert.equal(searchRes.status, "ok");
  assert.equal(tokenCallCount, 2);
  assert.equal(searchRes.data.results[0].hotel_id, "rg-2321793");
  assert.equal(searchRes.data.results[0].price.nightly_cny, 860);
  assert.ok(searchRes.data.results[0].hotel_url.startsWith("https://www.bitvoya.com/hotel/rg-2321793"));
  assert.ok(!searchRes.data.results[0].booking_url.includes("rollinggo.ai"));

  const detailMissing = await getGlobalHotelDetail(client, {});
  assert.equal(detailMissing.status, "not_found");
});

test("searchGlobalHotels filters distant 33km POI outliers and relaxes strict budget cap when needed", async () => {
  const calls = [];
  const mockClient = {
    getNode: () => "ai",
    getFxRatesToCny: async () => ({ CNY: 1, USD: 7.2 }),
    searchHotels: async (args) => {
      calls.push(args);
      if (args.hotelTags?.maxPricePerNight) {
        // Simulates upstream returning a single 33km airport hotel when maxPricePerNight=600 on Bund
        return {
          node: "ai",
          isError: false,
          raw: {
            success: true,
            hotelInformationList: [
              {
                hotelId: 123640,
                name: "上海大众空港宾馆",
                distanceInMeters: 33100,
                price: { hasPrice: true, lowestPrice: 558, currency: "CNY" },
              },
            ],
          },
        };
      }
      // Relaxed query without maxPricePerNight returns real nearby Bund hotels
      return {
        node: "ai",
        isError: false,
        raw: {
          success: true,
          hotelInformationList: [
            {
              hotelId: 5001,
              name: "上海裕景大饭店",
              distanceInMeters: 760,
              price: { hasPrice: true, lowestPrice: 612, currency: "CNY" },
            },
            {
              hotelId: 5002,
              name: "上海外滩东方商旅酒店",
              distanceInMeters: 920,
              price: { hasPrice: true, lowestPrice: 780, currency: "CNY" },
            },
          ],
        },
      };
    },
  };

  const res = await searchGlobalHotels(mockClient, {
    place: "上海外滩",
    place_type: "point_of_interest",
    max_price_per_night: 600,
    language: "zh-CN",
    currency: "CNY",
  });

  assert.equal(calls.length, 2);
  assert.equal(res.status, "ok");
  assert.equal(res.data.budget_relaxed, true);
  assert.equal(res.data.within_budget_count, 0);
  assert.equal(res.data.results.length, 2);
  assert.equal(res.data.results[0].hotel_id, "rg-5001");
  assert.equal(res.data.results[0].price.within_budget, false);
  assert.ok(res.data.results.every((h) => h.distance_meters <= 8000));
  assert.ok(res.data.results.every((h) => h.hotel_url.startsWith("https://www.bitvoya.com/hotel/rg-")));
  assert.ok(res.summary.includes("600"));
});
