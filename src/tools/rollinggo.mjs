import { buildAgenticToolResult, buildEntityRefs, buildNextTool } from "../agentic-output.mjs";
import {
  compactRoomRatePlans,
  computeNights,
  convertAmountToCny,
  ensureBookingUrlAttribution,
  normalizeRollingGoCurrency,
  normalizeRollingGoLanguage,
  normalizeRollingGoPlaceType,
  parseRollingGoHotelId,
  sanitizePriceConfirmPayload,
  stripHtmlTags,
} from "../rollinggo-client.mjs";

function tomorrowIso() {
  return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
}

function addDaysIso(dateIso, days) {
  const ts = Date.parse(`${dateIso}T00:00:00Z`);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts + days * 86_400_000).toISOString().slice(0, 10);
}

function normalizeSearchHotel(hotel, { node, clientId, checkin, checkout, adults, fxRates }) {
  const parsedId = parseRollingGoHotelId(hotel?.hotelId);
  if (!parsedId) return null;
  const priceObj = hotel?.price && typeof hotel.price === "object" ? hotel.price : {};
  const hasPrice = Boolean(priceObj.hasPrice && Number(priceObj.lowestPrice) > 0);
  const lowestPrice = hasPrice ? Math.round(Number(priceObj.lowestPrice) * 100) / 100 : null;
  const currency = String(priceObj.currency || "USD").trim().toUpperCase();
  const nightlyCny = hasPrice ? convertAmountToCny(lowestPrice, currency, fxRates) : null;

  return {
    hotel_id: parsedId.prefixedId,
    provider: "rollinggo",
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
      message: priceObj.message || null,
    },
    booking_url: ensureBookingUrlAttribution(hotel?.bookingUrl, {
      hotelId: parsedId.numericId,
      node,
      checkin,
      checkout,
      adults,
      roomCount: 1,
      clientId,
    }),
  };
}

export async function searchGlobalHotels(rgClient, args = {}) {
  const place = String(args.place || args.query || "").trim();
  const originQuery = String(args.origin_query || args.query || place).trim();
  const placeType = normalizeRollingGoPlaceType(args.place_type || "city");
  const checkin = args.checkin ? String(args.checkin).trim() : null;
  const checkout = args.checkout ? String(args.checkout).trim() : null;
  const stayNights = checkin && checkout ? computeNights(checkin, checkout) : Number(args.stay_nights) || 1;
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const size = Math.max(1, Math.min(10, Number(args.limit) || 6));
  const language = normalizeRollingGoLanguage(args.language || "en");
  const currency = normalizeRollingGoCurrency(args.currency, language === "ZH" ? "CNY" : "USD");

  const upstreamArgs = {
    originQuery,
    place,
    placeType,
    size,
    localeParam: { language, currency },
    ...(args.next_page_token ? { nextPageToken: String(args.next_page_token) } : {}),
  };

  if (checkin || args.adult_num || args.adults || args.stay_nights) {
    upstreamArgs.checkInParam = {
      checkInDate: checkin || tomorrowIso(),
      stayNights: Math.max(1, Math.min(28, stayNights)),
      adultCount: adults,
    };
  }

  const filterOptions = {};
  if (Number.isFinite(Number(args.distance_in_meter)) && Number(args.distance_in_meter) > 0) {
    filterOptions.distanceInMeter = Math.round(Number(args.distance_in_meter));
  }
  if (Array.isArray(args.star_ratings) && args.star_ratings.length > 0) {
    filterOptions.starRatings = args.star_ratings;
  }
  if (Object.keys(filterOptions).length > 0) {
    upstreamArgs.filterOptions = filterOptions;
  }

  const hotelTags = {};
  if (Array.isArray(args.required_tags) && args.required_tags.length > 0) {
    hotelTags.requiredTags = args.required_tags;
  }
  if (Array.isArray(args.preferred_brands) && args.preferred_brands.length > 0) {
    hotelTags.preferredBrands = args.preferred_brands;
  }
  if (Number.isFinite(Number(args.max_price_per_night)) && Number(args.max_price_per_night) > 0) {
    hotelTags.maxPricePerNight = Number(args.max_price_per_night);
  }
  if (Object.keys(hotelTags).length > 0) {
    upstreamArgs.hotelTags = hotelTags;
  }

  const [{ raw, isError, node }, fxRates] = await Promise.all([
    rgClient.searchHotels(upstreamArgs),
    rgClient.getFxRatesToCny(),
  ]);

  if (isError || !raw || raw.success === false) {
    return buildAgenticToolResult({
      tool: "search_global_hotels",
      status: "not_found",
      intent: "global_hotel_search",
      summary: raw?.message || `Global hotel search found no results for "${place}".`,
      warnings: [raw?.message || "RollingGo global search returned no results."],
      data: {
        provider: "rollinggo",
        query: { place, place_type: placeType, checkin, checkout, adults, language, currency },
        results: [],
      },
    });
  }

  const effectiveCheckin = upstreamArgs.checkInParam?.checkInDate || null;
  const effectiveCheckout =
    checkout || (effectiveCheckin ? addDaysIso(effectiveCheckin, stayNights) : null);

  const hotels = (Array.isArray(raw.hotelInformationList) ? raw.hotelInformationList : [])
    .map((h) =>
      normalizeSearchHotel(h, {
        node,
        clientId: rgClient.getClientId(),
        checkin: effectiveCheckin,
        checkout: effectiveCheckout,
        adults,
        fxRates,
      })
    )
    .filter(Boolean);

  return buildAgenticToolResult({
    tool: "search_global_hotels",
    status: hotels.length > 0 ? "ok" : "not_found",
    intent: "global_hotel_search",
    summary:
      hotels.length > 0
        ? `Found ${hotels.length} global partner hotel(s) near "${place}". These are standard global inventory without Bitvoya luxury member perks; use get_global_hotel_detail for live room plans.`
        : `No global partner hotels matched "${place}".`,
    entity_refs: buildEntityRefs({
      hotel_ids: hotels.map((h) => h.hotel_id),
    }),
    recommended_next_tools:
      hotels.length > 0
        ? [
            buildNextTool(
              "get_global_hotel_detail",
              "Fetch live compacted room rate plans, room facilities, and hotel static details for a selected rg:<id> hotel.",
              ["hotel_id", "checkin", "checkout"]
            ),
          ]
        : [],
    pricing_notes: [
      "Global partner inventory (RollingGo) does not include Bitvoya luxury membership privileges (breakfast/credits/upgrades) unless explicitly stated in a room's meal plan.",
      "Booking URLs carry Bitvoya partner attribution; guests complete checkout on the partner booking page.",
    ],
    data: {
      provider: "rollinggo",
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
      },
      count: hotels.length,
      next_page_token: raw.nextPageToken || null,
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
      summary: "Provide either hotel_id (e.g. rg:537) or hotel_name.",
      warnings: ["Missing hotel_id and hotel_name."],
      data: { provider: "rollinggo", found: false },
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
      summary: `Could not load global partner hotel details for "${args.hotel_id || hotelName}".`,
      data: { provider: "rollinggo", found: false },
    });
  }

  const prefixedId = resolvedNumericId ? `rg:${resolvedNumericId}` : String(args.hotel_id || "");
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
  const bookingUrl = ensureBookingUrlAttribution(detailRaw?.bookingUrl, {
    hotelId: resolvedNumericId,
    node,
    checkin,
    checkout,
    adults,
    roomCount,
    children: childAges.length,
    clientId: rgClient.getClientId(),
  });

  const hotelBlock = {
    hotel_id: prefixedId,
    provider: "rollinggo",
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
    booking_url: bookingUrl,
  };

  return buildAgenticToolResult({
    tool: "get_global_hotel_detail",
    status: "ok",
    intent: includeRates ? "global_hotel_rooms_and_detail" : "global_hotel_detail",
    summary: includeRates
      ? `${hotelBlock.hotel_name || prefixedId}: returned ${compacted?.returned_room_count ?? 0} room group(s) (compacted from ${compacted?.raw_plan_count ?? 0} live plans) for ${checkin} to ${checkout}.`
      : `Loaded static hotel profile for ${hotelBlock.hotel_name || prefixedId}. Provide checkin and checkout dates to inspect live rooms and rates.`,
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
              "Return the partner booking URL (or payment URL when enabled) so the traveler can complete checkout safely.",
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
      "Rates include taxes as quoted by RollingGo. Native currency is always preserved alongside an estimated CNY equivalent.",
      "Global partner hotels do not include Bitvoya luxury member perks unless explicitly shown in the rate plan.",
    ],
    data: {
      provider: "rollinggo",
      node,
      hotel: hotelBlock,
      stay: checkin && checkout ? { checkin, checkout, nights, room_count: roomCount, adults, child_ages: childAges } : null,
      booking_url: bookingUrl,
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
      summary: "hotel_id (rg:<id>), rate_plan_id, checkin, and checkout are required to confirm a rate.",
      data: { provider: "rollinggo", confirmed: false },
    });
  }

  const numOfRooms = Math.max(1, Math.min(5, Number(args.room_count) || 1));
  const adults = Math.max(1, Math.min(8, Number(args.adult_num || args.adults) || 2));
  const childAges = Array.isArray(args.child_ages)
    ? args.child_ages.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 17)
    : [];
  const language = normalizeRollingGoLanguage(args.language || "en");
  const currency = normalizeRollingGoCurrency(args.currency, language === "ZH" ? "CNY" : "USD");

  // RollingGo live schema strictly requires occupancyDetails[].roomNum (1..numOfRooms).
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
      warnings: [quote.message || "RollingGo price confirmation failed."],
      data: { provider: "rollinggo", confirmed: false, quote },
    });
  }

  const bookingUrl = ensureBookingUrlAttribution(null, {
    hotelId: parsedId.numericId,
    node,
    checkin,
    checkout,
    adults,
    roomCount: numOfRooms,
    children: childAges.length,
    clientId: rgClient.getClientId(),
  });

  return buildAgenticToolResult({
    tool: "quote_global_hotel_rate",
    status: "ok",
    intent: "global_hotel_rate_quote",
    summary: `Rate confirmed for ${quote.hotel_name || parsedId.prefixedId} (${quote.room_name || "room"}): ${quote.total_price} ${quote.currency} total. Locked for 30 minutes (reference ${quote.reference_no}).`,
    entity_refs: buildEntityRefs({
      hotel_ids: [parsedId.prefixedId],
      rate_ids: [ratePlanId],
    }),
    recommended_next_tools: [
      buildNextTool(
        "create_global_booking_handoff",
        "Generate the secure checkout / partner booking link for the traveler.",
        ["hotel_id", "checkin", "checkout"]
      ),
    ],
    data: {
      provider: "rollinggo",
      node,
      confirmed: true,
      quote,
      booking_url: bookingUrl,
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

  const bookingUrl = ensureBookingUrlAttribution(args.booking_url, {
    hotelId: parsedId?.numericId,
    node: rgClient.getNode(),
    checkin,
    checkout,
    adults,
    roomCount,
    clientId: rgClient.getClientId(),
  });

  // Phase 6A (default): Zero-risk attributed partner redirect URL.
  // Avoids mixing multiple end-users' orders inside Bitvoya's fixed RollingGo service account.
  if (mode !== "order_payment_url") {
    if (!bookingUrl) {
      return buildAgenticToolResult({
        tool: "create_global_booking_handoff",
        status: "not_found",
        intent: "global_booking_handoff",
        summary: "Provide hotel_id (rg:<id>) or booking_url to build a partner booking handoff link.",
        data: { provider: "rollinggo", mode: "redirect_url", handoff_ready: false },
      });
    }

    return buildAgenticToolResult({
      tool: "create_global_booking_handoff",
      status: "ok",
      intent: "global_booking_handoff",
      summary:
        "Partner checkout link ready. Share checkout_url with the traveler to review the room and complete payment directly on RollingGo (card details are never collected in chat).",
      entity_refs: buildEntityRefs({
        hotel_ids: parsedId ? [parsedId.prefixedId] : [],
      }),
      data: {
        provider: "rollinggo",
        mode: "redirect_url",
        handoff_ready: true,
        hotel_id: parsedId?.prefixedId || null,
        reference_no: args.reference_no || null,
        checkout_url: bookingUrl,
        booking_url: bookingUrl,
        payment_method: "partner_hosted_checkout",
        instructions:
          "Open checkout_url in a browser to complete guest details and payment on RollingGo (Alipay, WeChat Pay, or card).",
      },
    });
  }

  // Phase 6B (opt-in): Create RollingGo order and return Dida hosted paymentUrl.
  const referenceNo = String(args.reference_no || "").trim();
  const contact = args.contact;
  const guestList = args.guest_list;
  if (!referenceNo || !contact?.first_name || !contact?.last_name || !Array.isArray(guestList) || guestList.length === 0) {
    return buildAgenticToolResult({
      tool: "create_global_booking_handoff",
      status: "not_found",
      intent: "global_booking_handoff",
      summary:
        "order_payment_url mode requires reference_no (from quote_global_hotel_rate), contact (first_name, last_name, phone/email), and guest_list.",
      data: { provider: "rollinggo", mode: "order_payment_url", handoff_ready: false, fallback_booking_url: bookingUrl },
    });
  }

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
  if (isError || !raw?.success || !bookingResult?.paymentUrl) {
    return buildAgenticToolResult({
      tool: "create_global_booking_handoff",
      status: "not_found",
      intent: "global_booking_handoff",
      summary: raw?.message || "Could not create RollingGo booking order; fall back to booking_url.",
      warnings: [raw?.message || "RollingGo booking creation failed."],
      data: {
        provider: "rollinggo",
        mode: "order_payment_url",
        handoff_ready: false,
        fallback_booking_url: bookingUrl,
      },
    });
  }

  return buildAgenticToolResult({
    tool: "create_global_booking_handoff",
    status: "ok",
    intent: "global_booking_handoff",
    summary: `RollingGo order ${bookingResult.orderNo} created. Share payment_url with the traveler to complete payment before the deadline.`,
    data: {
      provider: "rollinggo",
      mode: "order_payment_url",
      handoff_ready: true,
      order_no: bookingResult.orderNo,
      payment_type: bookingResult.paymentType || "URL",
      payment_url: bookingResult.paymentUrl,
      checkout_url: bookingResult.paymentUrl,
      fallback_booking_url: bookingUrl,
    },
  });
}
