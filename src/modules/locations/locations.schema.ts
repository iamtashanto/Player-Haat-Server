import { registerRoute } from "../../lib/openapi.js";
import { z } from "../../lib/zod.js";

const id = z.coerce.number().int().positive();
export const districtsQuery = z.object({ divisionId: id });
export const upazilasQuery = z.object({ districtId: id });
export const unionsQuery = z.object({ upazilaId: id });
export const placesQuery = z.object({ upazilaId: id.optional(), districtId: id.optional() });
export const searchQuery = z.object({
  q: z.string().trim().min(2).max(60).openapi({ example: "latachapli kalapara", description: "Any part of an address, one or more words, Bangla or English." }),
  level: z
    .enum(["district", "upazila", "union", "place"])
    .optional()
    .openapi({ description: "Restrict to one level; omit to search all four (a `place` is a village, town, bazaar, island, beach or well-known area like Kuakata)." }),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const nearestQuery = z.object({
  lat: z.coerce.number().min(20.5).max(26.7).openapi({ example: 22.3569, description: "Inside Bangladesh." }),
  lng: z.coerce.number().min(88).max(92.8).openapi({ example: 91.7832 }),
});

const Name = { id: z.number().int(), nameBn: z.string(), nameEn: z.string(), slug: z.string() };
const Ref = z.object({ id: z.number().int(), nameBn: z.string(), nameEn: z.string() });
const T = "Reference";
const list = (shape: z.ZodRawShape) => z.array(z.object({ ...Name, ...shape }));

registerRoute({ method: "get", path: "/locations/divisions", tag: T, summary: "List divisions", response: list({}) });
registerRoute({ method: "get", path: "/locations/districts", tag: T, summary: "Districts of a division", query: districtsQuery, response: list({ divisionId: z.number(), lat: z.number().nullable(), lng: z.number().nullable() }), errors: [422] });
registerRoute({ method: "get", path: "/locations/upazilas", tag: T, summary: "Upazilas of a district", query: upazilasQuery, response: list({ districtId: z.number(), lat: z.number().nullable(), lng: z.number().nullable() }), errors: [422] });
registerRoute({ method: "get", path: "/locations/unions", tag: T, summary: "Unions of an upazila", query: unionsQuery, response: list({ upazilaId: z.number() }), errors: [422] });
registerRoute({
  method: "get",
  path: "/locations/places",
  tag: T,
  summary: "Places (villages, towns, bazaars, beaches, areas) of an upazila or district",
  query: placesQuery,
  response: z.array(z.object({
    id: z.number().int(),
    nameEn: z.string(),
    nameBn: z.string().nullable(),
    kind: z.string(),
    lat: z.number(),
    lng: z.number(),
    districtId: z.number(),
    upazilaId: z.number().nullable(),
  })),
  errors: [422],
});
registerRoute({
  method: "get",
  path: "/locations/search",
  tag: T,
  summary: "Search places by Bangla or English name",
  query: searchQuery,
  response: z.array(
    z.object({ level: z.enum(["district", "upazila", "union", "place"]), id: z.number(), kind: z.enum(["VILLAGE", "TOWN", "MARKET", "ISLAND", "BEACH", "AREA"]).optional().openapi({ description: "Places only." }), lat: z.number().optional(), lng: z.number().optional(), nameBn: z.string(), nameEn: z.string(), division: Ref.nullable(), district: Ref.nullable(), upazila: Ref.nullable(), postcodes: z.array(z.object({ code: z.string(), office: z.string() })).openapi({ description: "Post offices of the upazila (for upazila and union results). Type a 4-digit code to find its upazila." }) }),
  ),
  errors: [422],
});
registerRoute({
  method: "get",
  path: "/locations/by-ip",
  tag: T,
  summary: "Approximate area from the internet connection",
  description: "For when GPS is unavailable. Town-level only, always `approximate: true`. 404 when the connection is outside Bangladesh or unknown. Never cached; nothing is stored.",
  response: z.object({
    division: Ref,
    district: Ref,
    upazila: Ref.nullable(),
    precision: z.enum(["upazila", "district"]),
    nearBorder: z.boolean(),
    lat: z.number(),
    lng: z.number(),
    approximate: z.literal(true),
  }),
  errors: [404],
});
const nearestResponse = z.object({
  division: Ref,
  district: Ref,
  upazila: Ref.nullable(),
  precision: z.enum(["upazila", "district"]),
  nearBorder: z.boolean(),
});

registerRoute({
  method: "post",
  path: "/locations/nearest",
  tag: T,
  summary: "The area that contains a coordinate",
  description: "Returns the containing district and upazila from local boundary data. Sends coordinates in the body and returns a non-cacheable response.",
  body: nearestQuery,
  response: nearestResponse,
  errors: [404, 422],
});

registerRoute({
  method: "get",
  path: "/locations/nearest",
  tag: T,
  summary: "The area that contains a coordinate",
  description:
    "Point-in-polygon on our own boundary data (no third party). Returns the CONTAINING division › district › upazila; `upazila` is null where no polygon exists, and unions are always a manual pick. `nearBorder` = just outside every polygon but within 2 km (simplified edges, shorelines). 404 outside Bangladesh. The coordinate is not stored or logged.",
  query: nearestQuery,
  response: nearestResponse,
  errors: [404, 422],
});
