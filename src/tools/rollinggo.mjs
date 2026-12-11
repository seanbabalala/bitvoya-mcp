import { buildAgenticToolResult, buildEntityRefs, buildNextTool } from "../agentic-output.mjs";
import {
  compactRoomRatePlans,
  computeNights,
  convertAmountToCny,
  normalizeRollingGoCurrency,
  normalizeRollingGoLanguage,
  normalizeRollingGoPlaceType,
  parseRollingGoHotelId,
  sanitizePriceConfirmPayload,
  stripHtmlTags,
} from "../rollinggo-client.mjs";

const BITVOYA_WEB_BASE = (process.env.BITVOYA_WEB_BASE_URL || "https://www.bitvoya.com").replace(/\/+$/, "");

const POI_PLACE_TYPES = new Set([
  "airport",
  "point_of_interest",
  "train_station",
  "subway_station",
  "detailed address",
]);

function tomorrowIso() {
  return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
}

function addDaysIso(dateIso, days) {
  const ts = Date.parse(`${dateIso}T00:00:00Z`);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts + days * 86_400_000).toISOString().slice(0, 10);
}

export function buildBitvoyaGlobalHotelUrl({ hotelId, checkin, checkout, adults, roomCount } = {}) {
  const parsed = parseRollingGoHotelId(hotelId);
  if (!parsed) return null;
  const url = new URL(`${BITVOYA_WEB_BASE}/hotel/rg-${parsed.numericId}`);
  if (checkin) url.searchParams.set("checkin", checkin);
  if (checkout) url.searchParams.set("checkout", checkout);
  if (adults) url.searchParams.set("adults", String(adults));
  if (roomCount && roomCount > 1) url.searchParams.set("rooms", String(roomCount));
  return url.toString();
}

function normalizeSearchHotel(hotel, { checkin, checkout, adults, fxRates, maxPriceCny }) {
  const parsedId = parseRollingGoHotelId(hotel?.hotelId);
  if (!parsedId) return null;
  const priceObj = hotel?.price && typeof hotel.price === "object" ? hotel.price : {};
  const hasPrice = Boolean(priceObj.hasPrice && Number(priceObj.lowestPrice) > 0);
  const lowestPrice = hasPrice ? Math.round(Number(priceObj.lowestPrice) * 100) / 100 : null;
  const currency = String(priceObj.currency || "USD").trim().toUpperCase();
  const nightlyCny = hasPrice ? convertAmountToCny(lowestPrice, currency, fxRates) : null;
  const bitvoyaUrl = buildBitvoyaGlobalHotelUrl({
    hotelId: parsedId.numericId,
    checkin,
    checkout,
    adults,
    roomCount: 1,
  });

  return {
    hotel_id: `rg-${parsedId.numericId}`,
    provider: "global",
    provider_hotel_id: parsedId.numericId,
    hotel_name: String(hotel?.name || hotel?.nameEn || "").trim(),
    hotel_name_en: String(hotel?.nameEn || hotel?.name || "").trim() || null,
    brand: hotel?.brand || null,
    address: hotel?.address || null,
    area_code: hotel?.areaCode || null,
    star_rating: Number.isFinite(Number(hotel?.starRating)) ? Number(hotel.starRating) : null,
    distance_meters: Number.isFinite(Number(hotel?.distanceInMeters))
      ? Number(hotel.distanceInMeters)
      : null,
    coordinates:
      Number.isFinite(Number(hotel?.latitude)) && Number.isFinite(Number(hotel?.longitude))
        ? { lat: Number(hotel.latitude), lng: Number(hotel.longitude) }
        : null,
    image_url:
      typeof hotel?.imageUrl === "string" && /^https?:\/\//i.test(hotel.imageUrl.trim())
        ? hotel.imageUrl.trim()
        : null,
    description: stripHtmlTags(hotel?.description, 260),
    amenities: Array.isArray(hotel?.hotelAmenities) ? hotel.hotelAmenities.slice(0, 10) : [],
    tags: Array.isArray(hotel?.tags) ? hotel.tags.slice(0, 8) : [],
    price: {
      available: hasPrice,
      nightly_price: lowestPrice,
      currency,
      nightly_cny: nightlyCny,
      ...(typeof maxPriceCny === "number" && maxPriceCny > 0 && nightlyCny !== null
        ? { within_budget: nightlyCny <= maxPriceCny }
        : {}),
    },
    hotel_url: bitvoyaUrl,
    booking_url: bitvoyaUrl,
  };
}

function filterNearbyHotels(hotels, { isPoi, maxDistanceMeters }) {
  if (!isPoi) return hotels;
  const ceiling = Math.max(Math.round(maxDistanceMeters * 1.6), 8000);
  const within = hotels.filter(
    (h) => h.distance_meters === null || h.distance_meters <= ceiling
  );
  return within;
}

export async function searchGlobalHotels(rgClient, args = {}) {
  const place = String(args.place || args.query || "").trim();
  const originQuery = String(args.origin_query || args.query || place).trim();
  const placeType = normalizeRollingGoPlaceType(args.place_type || "city");
  const isPoi = POI_PLACE_TYPES.has(placeType);
  const checkin = args.checkin ? String(args.checkin).trim() : null;
  const checkout = args.checkout ? String(args.checkout).trim() : null;
  const stayNights = checkin && checkout ? computeNights(checkin, checkout) : Number(args.stay_nights) || 1;
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const size = Math.max(1, Math.min(10, Number(args.limit) || 6));
  const language = normalizeRollingGoLanguage(args.language || "en");
  const currency = normalizeRollingGoCurrency(args.currency, language === "ZH" ? "CNY" : "USD");
  const maxPriceCny =
    Number.isFinite(Number(args.max_price_per_night)) && Number(args.max_price_per_night) > 0
      ? Number(args.max_price_per_night)
      : null;
  const requestedDistance =
    Number.isFinite(Number(args.distance_in_meter)) && Number(args.distance_in_meter) > 0
      ? Math.round(Number(args.distance_in_meter))
      : isPoi
        ? 5000
        : null;

  const buildUpstreamArgs = ({ includeMaxPrice }) => {
    const payload = {
      originQuery,
      place,
      placeType,
      size: Math.min(10, Math.max(size, 6)),
      localeParam: { language, currency },
      ...(args.next_page_token ? { nextPageToken: String(args.next_page_token) } : {}),
    };

    if (checkin || args.adult_num || args.adults || args.stay_nights) {
      payload.checkInParam = {
        checkInDate: checkin || tomorrowIso(),
        stayNights: Math.max(1, Math.min(28, stayNights)),
        adultCount: adults,
      };
    }

    const filterOptions = {};
    if (requestedDistance) {
      filterOptions.distanceInMeter = requestedDistance;
    }
    if (Array.isArray(args.star_ratings) && args.star_ratings.length > 0) {
      filterOptions.starRatings = args.star_ratings;
    }
    if (Object.keys(filterOptions).length > 0) {
      payload.filterOptions = filterOptions;
    }

    const hotelTags = {};
    if (Array.isArray(args.required_tags) && args.required_tags.length > 0) {
      hotelTags.requiredTags = args.required_tags;
    }
    if (Array.isArray(args.preferred_brands) && args.preferred_brands.length > 0) {
      hotelTags.preferredBrands = args.preferred_brands;
    }
    if (includeMaxPrice && maxPriceCny !== null) {
      hotelTags.maxPricePerNight = maxPriceCny;
    }
    if (Object.keys(hotelTags).length > 0) {
      payload.hotelTags = hotelTags;
    }
    return payload;
  };

  const primaryArgs = buildUpstreamArgs({ includeMaxPrice: Boolean(maxPriceCny) });
  const effectiveCheckin = primaryArgs.checkInParam?.checkInDate || null;
  const effectiveCheckout =
    checkout || (effectiveCheckin ? addDaysIso(effectiveCheckin, stayNights) : null);

  const [{ raw, isError, node }, fxRates] = await Promise.all([
    rgClient.searchHotels(primaryArgs),
    rgClient.getFxRatesToCny(),
  ]);

  const mapRaw = (rawPayload) => {
    const mapped = (Array.isArray(rawPayload?.hotelInformationList) ? rawPayload.hotelInformationList : [])
      .map((h) =>
        normalizeSearchHotel(h, {
          checkin: effectiveCheckin,
          checkout: effectiveCheckout,
          adults,
          fxRates,
          maxPriceCny,
        })
      )
      .filter(Boolean);
    return filterNearbyHotels(mapped, {
      isPoi,
      maxDistanceMeters: requestedDistance || 5000,
    });
  };

  let hotels = !isError && raw && raw.success !== false ? mapRaw(raw) : [];
  let budgetRelaxed = false;
  let nextPageToken = raw?.nextPageToken || null;

  // Smart budget fallback: if upstream strict maxPricePerNight returned < 2 nearby hotels
  // (e.g. Bund hotels start at ¥612 while user asked for ¥600), re-query without the hard cap,
  // keep nearby results sorted by price ascending, and transparently inform the agent/traveler.
  if (maxPriceCny !== null && hotels.length < 2) {
    try {
      const relaxedRes = await rgClient.searchHotels(buildUpstreamArgs({ includeMaxPrice: false }));
      if (!relaxedRes.isError && relaxedRes.raw && relaxedRes.raw.success !== false) {
        const relaxedHotels = mapRaw(relaxedRes.raw);
        if (relaxedHotels.length > hotels.length) {
          const seen = new Set(hotels.map((h) => h.hotel_id));
          const extras = relaxedHotels
            .filter((h) => !seen.has(h.hotel_id))
            .sort(
              (a, b) =>
                (a.price.nightly_cny ?? Number.POSITIVE_INFINITY) -
                (b.price.nightly_cny ?? Number.POSITIVE_INFINITY)
            );
          hotels = [...hotels, ...extras];
          budgetRelaxed = true;
          nextPageToken = relaxedRes.raw.nextPageToken || nextPageToken;
        }
      }
    } catch {
      // Keep whatever primary returned
    }
  }

  if (maxPriceCny !== null) {
    hotels.sort((a, b) => {
      const aIn = a.price.within_budget ? 0 : 1;
      const bIn = b.price.within_budget ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
      return (a.price.nightly_cny ?? Number.POSITIVE_INFINITY) - (b.price.nightly_cny ?? Number.POSITIVE_INFINITY);
    });
  }

  hotels = hotels.slice(0, size);

  if (hotels.length === 0) {
    return buildAgenticToolResult({
      tool: "search_global_hotels",
      status: "not_found",
      intent: "global_hotel_search",
      summary: `No nearby hotels matched "${place}"${maxPriceCny ? ` within ¥${maxPriceCny}/night` : ""}.`,
      warnings: [raw?.message || "No nearby global hotel candidates found."],
      data: {
        provider: "global",
        query: { place, place_type: placeType, checkin: effectiveCheckin, checkout: effectiveCheckout, adults, language, currency, max_price_per_night: maxPriceCny },
        budget_relaxed: budgetRelaxed,
        results: [],
      },
    });
  }

  const inBudgetCount = maxPriceCny !== null ? hotels.filter((h) => h.price.within_budget).length : hotels.length;
  const lowestPriceCny = hotels.reduce(
    (min, h) => (h.price.nightly_cny && h.price.nightly_cny < min ? h.price.nightly_cny : min),
    Number.POSITIVE_INFINITY
  );

  let summary;
  if (budgetRelaxed && inBudgetCount === 0 && Number.isFinite(lowestPriceCny)) {
    summary = `No nearby hotels under ¥${maxPriceCny}/night were found near "${place}"; showing ${hotels.length} closest lowest-priced nearby hotel(s) starting from ¥${Math.round(lowestPriceCny)}/night.`;
  } else if (budgetRelaxed && inBudgetCount > 0) {
    summary = `Found ${inBudgetCount} hotel(s) under ¥${maxPriceCny}/night near "${place}", plus ${hotels.length - inBudgetCount} closest nearby alternative(s).`;
  } else {
    summary = `Found ${hotels.length} global hotel(s) near "${place}". Guests view full photos, rooms, and book directly on Bitvoya (hotel_url).`;
  }

  return buildAgenticToolResult({
    tool: "search_global_hotels",
    status: "ok",
    intent: "global_hotel_search",
    summary,
    entity_refs: buildEntityRefs({
      hotel_ids: hotels.map((h) => h.hotel_id),
    }),
    recommended_next_tools: [
      buildNextTool(
        "get_global_hotel_detail",
        "Fetch full hotel photos, facilities, and compacted live room plans for a selected rg-<id> hotel.",
        ["hotel_id", "checkin", "checkout"]
      ),
    ],
    pricing_notes: [
      "Standard global inventory on Bitvoya does not include Bitvoya VIP membership privileges (hotel credits/upgrades) unless breakfast is included in the selected room rate.",
      ...(budgetRelaxed && inBudgetCount === 0
        ? [`No nearby hotels under ¥${maxPriceCny}/night were available; results include the closest lowest-priced nearby alternatives.`]
        : []),
    ],
    data: {
      provider: "global",
      node,
      query: {
        place,
        place_type: placeType,
        checkin: effectiveCheckin,
        checkout: effectiveCheckout,
        stay_nights: stayNights,
        adults,
        language,
        currency,
        max_price_per_night: maxPriceCny,
      },
      budget_relaxed: budgetRelaxed,
      within_budget_count: inBudgetCount,
      count: hotels.length,
      next_page_token: nextPageToken,
      results: hotels,
    },
  });
}

function normalizeStaticInfo(staticRaw) {
  const info = staticRaw?.hotelStaticInfo || staticRaw?.data || null;
  if (!info || typeof info !== "object") return null;
  const basic = info.basic || {};
  const location = info.location || info.contact || {};
  const images = Array.isArray(info.images)
    ? info.images
        .map((img) => (typeof img === "string" ? img : img?.url || img?.imageUrl))
        .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
        .slice(0, 5)
    : [];
  const facilities = Array.isArray(info.facilities)
    ? info.facilities
        .map((f) => (typeof f === "string" ? f : f?.name || f?.description))
        .filter(Boolean)
        .slice(0, 15)
    : [];
  const tags = Array.isArray(info.tags || info.featureTags)
    ? (info.tags || info.featureTags).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).slice(0, 10)
    : [];

  return {
    name: basic.name || null,
    star_rating: Number.isFinite(Number(basic.starRating)) ? Number(basic.starRating) : null,
    description: stripHtmlTags(basic.description, 800),
    phone: info.phone || location.phone || basic.phone || null,
    address: location.address || basic.address || null,
    city: location.city || basic.city || null,
    country: location.country || location.countryCode || null,
    check_in_time: info.policy?.checkInTime || info.servicePolicy?.checkInTime || null,
    check_out_time: info.policy?.checkOutTime || info.servicePolicy?.checkOutTime || null,
    images,
    facilities,
    tags,
  };
}

export async function getGlobalHotelDetail(rgClient, args = {}) {
  const parsedId = args.hotel_id ? parseRollingGoHotelId(args.hotel_id) : null;
  const hotelName = String(args.hotel_name || "").trim() || null;
  if (!parsedId && !hotelName) {
    return buildAgenticToolResult({
      tool: "get_global_hotel_detail",
      status: "not_found",
      intent: "global_hotel_detail",
      summary: "Provide either hotel_id (e.g. rg-537) or hotel_name.",
      warnings: ["Missing hotel_id and hotel_name."],
      data: { provider: "global", found: false },
    });
  }

  const language = normalizeRollingGoLanguage(args.language || "en");
  const currency = normalizeRollingGoCurrency(args.currency, language === "ZH" ? "CNY" : "USD");
  const checkin = args.checkin ? String(args.checkin).trim() : null;
  const checkout = args.checkout ? String(args.checkout).trim() : null;
  const roomCount = Math.max(1, Math.min(5, Number(args.room_count) || 1));
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const childAges = Array.isArray(args.child_ages)
    ? args.child_ages.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 17)
    : [];
  const roomLimit = Math.max(1, Math.min(12, Number(args.room_limit) || 8));
  const rateLimitPerRoom = Math.max(1, Math.min(5, Number(args.rate_limit_per_room) || 3));
  const includeRates = args.include_rates !== false && Boolean(checkin && checkout);

  const idPayload = parsedId ? { hotelId: parsedId.numericId } : { name: hotelName };
  const localeParam = { language, currency };

  const [staticRes, detailRes, fxRates] = await Promise.all([
    rgClient.getHotelStaticInfo({ ...idPayload, localeParam }).catch(() => ({ raw: null, isError: true })),
    includeRates
      ? rgClient
          .getHotelDetail({
            ...idPayload,
            dateParam: { checkInDate: checkin, checkOutDate: checkout },
            occupancyParam: {
              roomCount,
              adultCount: adults,
              childCount: childAges.length,
              ...(childAges.length > 0 ? { childAgeDetails: childAges } : {}),
            },
            localeParam,
          })
          .catch(() => ({ raw: null, isError: true }))
      : Promise.resolve({ raw: null, isError: false }),
    rgClient.getFxRatesToCny(),
  ]);

  const staticInfo = staticRes?.raw && !staticRes.isError ? normalizeStaticInfo(staticRes.raw) : null;
  const detailRaw = detailRes?.raw && !detailRes.isError && detailRes.raw.success !== false ? detailRes.raw : null;

  const resolvedNumericId =
    parsedId?.numericId ??
    parseRollingGoHotelId(detailRaw?.hotelId ?? staticRes?.raw?.hotelId)?.numericId ??
    null;

  if (!staticInfo && !detailRaw) {
    return buildAgenticToolResult({
      tool: "get_global_hotel_detail",
      status: "not_found",
      intent: "global_hotel_detail",
      summary: `Could not load hotel details for "${args.hotel_id || hotelName}".`,
      data: { provider: "global", found: false },
    });
  }

  const prefixedId = resolvedNumericId ? `rg-${resolvedNumericId}` : String(args.hotel_id || "");
  const nights = checkin && checkout ? computeNights(checkin, checkout) : 1;
  const compacted = detailRaw
    ? compactRoomRatePlans(detailRaw.roomRatePlans, {
        nights,
        roomCount,
        roomLimit,
        rateLimitPerRoom,
        fxRates,
      })
    : null;

  const node = detailRes?.node || staticRes?.node || rgClient.getNode();
  const bitvoyaUrl = buildBitvoyaGlobalHotelUrl({
    hotelId: resolvedNumericId,
    checkin,
    checkout,
    adults,
    roomCount,
  });

  const hotelBlock = {
    hotel_id: prefixedId,
    provider: "global",
    provider_hotel_id: resolvedNumericId,
    hotel_name: detailRaw?.name || staticInfo?.name || hotelName,
    hotel_name_en: detailRaw?.nameEn || staticInfo?.name || null,
    star_rating: staticInfo?.star_rating ?? null,
    address: staticInfo?.address ?? null,
    city: staticInfo?.city ?? null,
    country: staticInfo?.country ?? null,
    phone: staticInfo?.phone ?? null,
    check_in_time: staticInfo?.check_in_time ?? null,
    check_out_time: staticInfo?.check_out_time ?? null,
    description: staticInfo?.description ?? null,
    image_url: staticInfo?.images?.[0] ?? compacted?.rooms?.[0]?.room_info?.image_url ?? null,
    images: staticInfo?.images ?? [],
    facilities: staticInfo?.facilities ?? [],
    tags: staticInfo?.tags ?? [],
    hotel_url: bitvoyaUrl,
    booking_url: bitvoyaUrl,
  };

  return buildAgenticToolResult({
    tool: "get_global_hotel_detail",
    status: "ok",
    intent: includeRates ? "global_hotel_rooms_and_detail" : "global_hotel_detail",
    summary: includeRates
      ? `${hotelBlock.hotel_name || prefixedId}: returned ${compacted?.returned_room_count ?? 0} room group(s) (compacted from ${compacted?.raw_plan_count ?? 0} live plans) for ${checkin} to ${checkout}.`
      : `Loaded hotel profile for ${hotelBlock.hotel_name || prefixedId}. Provide checkin and checkout dates to inspect live rooms and rates.`,
    entity_refs: buildEntityRefs({
      hotel_ids: prefixedId ? [prefixedId] : [],
      rate_ids: (compacted?.rooms || [])
        .flatMap((r) => r.rates.map((rate) => rate.rate_plan_id))
        .filter(Boolean)
        .slice(0, 12),
    }),
    recommended_next_tools:
      compacted && compacted.returned_room_count > 0
        ? [
            buildNextTool(
              "quote_global_hotel_rate",
              "Verify and lock a specific rate_plan_id for 30 minutes before handing off to checkout.",
              ["hotel_id", "rate_plan_id", "checkin", "checkout"]
            ),
            buildNextTool(
              "create_global_booking_handoff",
              "Return the Bitvoya hotel checkout link (or direct payment URL when booking info is provided).",
              ["hotel_id", "checkin", "checkout"]
            ),
          ]
        : [
            buildNextTool(
              "get_global_hotel_detail",
              "Re-call with checkin and checkout dates to retrieve live room rates.",
              ["hotel_id", "checkin", "checkout"]
            ),
          ],
    pricing_notes: [
      "Rates include taxes. Native currency is always preserved alongside an estimated CNY total.",
      "Standard global inventory does not carry Bitvoya VIP member perks unless breakfast is explicitly included in the selected rate.",
    ],
    data: {
      provider: "global",
      node,
      hotel: hotelBlock,
      stay: checkin && checkout ? { checkin, checkout, nights, room_count: roomCount, adults, child_ages: childAges } : null,
      hotel_url: bitvoyaUrl,
      booking_url: bitvoyaUrl,
      rates: compacted,
    },
  });
}

export async function quoteGlobalHotelRate(rgClient, args = {}) {
  const parsedId = parseRollingGoHotelId(args.hotel_id);
  const ratePlanId = String(args.rate_plan_id || "").trim();
  const checkin = String(args.checkin || "").trim();
  const checkout = String(args.checkout || "").trim();
  if (!parsedId || !ratePlanId || !checkin || !checkout) {
    return buildAgenticToolResult({
      tool: "quote_global_hotel_rate",
      status: "not_found",
      intent: "global_hotel_rate_quote",
      summary: "hotel_id (rg-<id>), rate_plan_id, checkin, and checkout are required to confirm a rate.",
      data: { provider: "global", confirmed: false },
    });
  }

  const numOfRooms = Math.max(1, Math.min(5, Number(args.room_count) || 1));
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const childAges = Array.isArray(args.child_ages)
    ? args.child_ages.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 17)
    : [];
  const language = normalizeRollingGoLanguage(args.language || "en");
  const currency = normalizeRollingGoCurrency(args.currency, language === "ZH" ? "CNY" : "USD");

  const occupancyDetails = Array.from({ length: numOfRooms }, (_, idx) => ({
    roomNum: idx + 1,
    adultCount: adults,
    childCount: idx === 0 ? childAges.length : 0,
    ...(idx === 0 && childAges.length > 0 ? { childAgeDetails: childAges } : {}),
  }));

  const [{ raw, isError, node }, fxRates] = await Promise.all([
    rgClient.priceConfirm({
      hotelID: parsedId.numericId,
      ratePlanID: ratePlanId,
      numOfRooms,
      dateParam: { checkInDate: checkin, checkOutDate: checkout },
      occupancyDetails,
      localeParam: { language, currency },
    }),
    rgClient.getFxRatesToCny(),
  ]);

  const quote = sanitizePriceConfirmPayload(raw, fxRates);
  if (isError || !quote.success) {
    return buildAgenticToolResult({
      tool: "quote_global_hotel_rate",
      status: "not_found",
      intent: "global_hotel_rate_quote",
      summary: quote.message || "Rate could not be confirmed; availability or price may have changed.",
      warnings: [quote.message || "Price confirmation failed."],
      data: { provider: "global", confirmed: false, quote },
    });
  }

  const bitvoyaUrl = buildBitvoyaGlobalHotelUrl({
    hotelId: parsedId.numericId,
    checkin,
    checkout,
    adults,
    roomCount: numOfRooms,
  });

  return buildAgenticToolResult({
    tool: "quote_global_hotel_rate",
    status: "ok",
    intent: "global_hotel_rate_quote",
    summary: `Rate confirmed for ${quote.hotel_name || `rg-${parsedId.numericId}`} (${quote.room_name || "room"}): ${quote.total_price} ${quote.currency} total (≈ ¥${quote.total_cny}). Locked for 30 minutes (reference ${quote.reference_no}).`,
    entity_refs: buildEntityRefs({
      hotel_ids: [`rg-${parsedId.numericId}`],
      rate_ids: [ratePlanId],
    }),
    recommended_next_tools: [
      buildNextTool(
        "create_global_booking_handoff",
        "Generate the Bitvoya checkout link or hosted payment URL for the traveler.",
        ["hotel_id", "checkin", "checkout"]
      ),
    ],
    data: {
      provider: "global",
      node,
      confirmed: true,
      quote: { ...quote, hotel_id: `rg-${parsedId.numericId}` },
      hotel_url: bitvoyaUrl,
      booking_url: bitvoyaUrl,
    },
  });
}

export async function createGlobalBookingHandoff(rgClient, config, args = {}) {
  const mode = config?.rollingGo?.bookingMode || rgClient.getBookingMode() || "redirect_url";
  const parsedId = args.hotel_id ? parseRollingGoHotelId(args.hotel_id) : null;
  const checkin = args.checkin ? String(args.checkin).trim() : null;
  const checkout = args.checkout ? String(args.checkout).trim() : null;
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const roomCount = Math.max(1, Math.min(5, Number(args.room_count) || 1));

  const bitvoyaHotelUrl = buildBitvoyaGlobalHotelUrl({
    hotelId: parsedId?.numericId,
    checkin,
    checkout,
    adults,
    roomCount,
  });

  // If full booking payload (reference_no + contact + guest_list) is provided AND order_payment_url
  // mode is active, create the order directly and return the hosted payment cashier URL.
  const referenceNo = String(args.reference_no || "").trim();
  const contact = args.contact;
  const guestList = args.guest_list;
  const hasBookingPayload =
    Boolean(referenceNo && contact?.first_name && contact?.last_name && Array.isArray(guestList) && guestList.length > 0);

  if (mode === "order_payment_url" && hasBookingPayload) {
    const upstreamArgs = {
      referenceNo,
      contact: {
        firstName: String(contact.first_name).trim(),
        lastName: String(contact.last_name).trim(),
        ...(contact.phone ? { phone: String(contact.phone).trim() } : {}),
        ...(contact.email ? { email: String(contact.email).trim() } : {}),
      },
      guestList: guestList.map((room, idx) => ({
        roomNum: Number(room.room_num) || idx + 1,
        guestInfo: (Array.isArray(room.guests) ? room.guests : []).map((g) => ({
          firstName: String(g.first_name).trim(),
          lastName: String(g.last_name).trim(),
          isAdult: g.is_adult !== false,
          ...(g.is_adult === false && Number.isInteger(Number(g.age)) ? { age: Number(g.age) } : {}),
        })),
      })),
      ...(args.customer_request ? { customerRequest: String(args.customer_request).trim() } : {}),
    };

    const { raw, isError } = await rgClient.createBookingWithPaymentUrl(upstreamArgs);
    const bookingResult = raw?.bookingResult || null;
    if (!isError && raw?.success && bookingResult?.paymentUrl) {
      return buildAgenticToolResult({
        tool: "create_global_booking_handoff",
        status: "ok",
        intent: "global_booking_handoff",
        summary: `Order ${bookingResult.orderNo} created. Share payment_url with the traveler to complete payment safely in their browser.`,
        data: {
          provider: "global",
          mode: "order_payment_url",
          handoff_ready: true,
          order_no: bookingResult.orderNo,
          payment_type: bookingResult.paymentType || "URL",
          payment_url: bookingResult.paymentUrl,
          checkout_url: bookingResult.paymentUrl,
          hotel_url: bitvoyaHotelUrl,
        },
      });
    }
  }

  // Default: hand off to Bitvoya's own native hotel & checkout page (/hotel/rg-<id>) — NEVER to an external OTA storefront!
  if (!bitvoyaHotelUrl) {
    return buildAgenticToolResult({
      tool: "create_global_booking_handoff",
      status: "not_found",
      intent: "global_booking_handoff",
      summary: "Provide hotel_id (rg-<id>) to build the Bitvoya checkout link.",
      data: { provider: "global", mode: "bitvoya_native", handoff_ready: false },
    });
  }

  return buildAgenticToolResult({
    tool: "create_global_booking_handoff",
    status: "ok",
    intent: "global_booking_handoff",
    summary:
      "Bitvoya native booking link ready. Share checkout_url so the traveler can select their room and complete checkout directly on Bitvoya (card details are never collected in chat).",
    entity_refs: buildEntityRefs({
      hotel_ids: parsedId ? [`rg-${parsedId.numericId}`] : [],
    }),
    data: {
      provider: "global",
      mode: "bitvoya_native",
      handoff_ready: true,
      hotel_id: parsedId ? `rg-${parsedId.numericId}` : null,
      reference_no: referenceNo || null,
      checkout_url: bitvoyaHotelUrl,
      hotel_url: bitvoyaHotelUrl,
      booking_url: bitvoyaHotelUrl,
      payment_method: "bitvoya_native_checkout",
      instructions:
        "Open checkout_url on Bitvoya to confirm room details, enter guest information, and proceed to secure payment.",
    },
  });
}
