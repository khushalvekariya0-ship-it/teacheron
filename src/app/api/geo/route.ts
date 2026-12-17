import { US_STATES } from "@/lib/data/catalog";
import regionData from "@/lib/data/regions.json";
import { METROS } from "@/lib/data/geo";
import { COUNTRIES, countryName, DEFAULT_COUNTRY, isCountryCode, matchRegion, type Region } from "@/lib/location";
import { isPostalCode } from "@/lib/postal";
import { clientIp, json, rateLimit, tooMany } from "@/server/http";
import { pointOf } from "@/server/geocode";

/*
 * Place lookups for the location forms, in any country (country=XX, ISO code; the US when left out):
 *   ?q=<address>                         address suggestions ("Find your address"): city, state and postal code
 *   ?kind=city&q=<text>                  towns and cities, so the City box fills in the state
 *   ?kind=zips&city=…&state=…            that city's postal codes, so the code can follow the city
 *   ?kind=place&code=<postal code>       the city and state of a postal code
 *   ?kind=point&q=<place>[&country=XX]   map coordinates of a place, anywhere (search "near Rajkot")
 *   ?kind=near&lat=…&lng=…              the town at those coordinates ("Use my location")
 *   ?kind=suggest&q=…&from=list|map    countries, states and cities anywhere, for the tutor search box
 * Sources (free, no key): Photon (OpenStreetMap) for places; the US Census geocoder for a US street address
 * without a ZIP; Zippopotam.us for US ZIP codes and other countries' codes; India Post for Indian PIN codes.
 * `state` comes back as the 2-letter code in the US and the region's name elsewhere. Nothing is stored.
 */
export const dynamic = "force-dynamic";

export interface GeoResult {
  id: string;
  label: string;
  city: string;
  state: string;
  zip: string | null;
}

const STATE_CODE = new Map(US_STATES.map((s) => [s.label.toLowerCase(), s.value]));
const REGIONS = regionData as unknown as Record<string, [string, string?][]>;
const regionsOf = (country: string): Region[] => (REGIONS[country] ?? []).map(([name, code]) => ({ name, code }));
const UA = "TutorLink/1.0 (address lookup)";
const cache = new Map<string, unknown>();
const remember = <T,>(key: string, value: T): T => {
  // "Nothing found" isn't kept: the service may only have been down.
  if (value === null || (Array.isArray(value) && !value.length)) return value;
  if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
};
const norm = (s: string | null | undefined) => (s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** A map service's region name → what the forms save (US code, or the region's name from our list). */
function stateFor(country: string, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (country === "US") return STATE_CODE.get(raw.toLowerCase());
  return matchRegion(regionsOf(country), raw)?.name ?? raw;
}

type PhotonProps = { type?: string; name?: string; housenumber?: string; street?: string; city?: string; district?: string; county?: string; state?: string; postcode?: string; countrycode?: string; osm_id?: number };

async function photon(q: string, kind: "address" | "city", country: string): Promise<PhotonProps[]> {
  // The US keeps its map box (sharper results); elsewhere the whole world is searched and filtered.
  const box = country === "US" ? "&bbox=-180,17,-64,72" : "";
  const url = `https://photon.komoot.io/api/?lang=en&limit=${country === "US" ? 10 : 20}${box}${kind === "city" ? "&layer=city" : ""}&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`photon ${res.status}`);
  const body = (await res.json()) as { features?: { properties?: PhotonProps }[] };
  return (body.features ?? []).map((f) => f.properties ?? {}).filter((p) => p.countrycode === country);
}

async function censusZip(address: string): Promise<string | null> {
  try {
    const url = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(4000) });
    const body = (await res.json()) as { result?: { addressMatches?: { addressComponents?: { zip?: string } }[] } };
    const zip = body.result?.addressMatches?.[0]?.addressComponents?.zip ?? "";
    return /^\d{5}$/.test(zip) ? zip : null;
  } catch {
    return null;
  }
}

async function lookup(q: string, kind: "address" | "city", country: string): Promise<GeoResult[]> {
  let found = await photon(q, kind, country);
  // A place name shared with other countries ("Manchester") may need the country to come up.
  if (found.length < 3 && country !== "US") found = [...found, ...(await photon(`${q}, ${countryName(country)}`, kind, country))];
  const seen = new Set<string>();
  const picked: (GeoResult & { street?: string })[] = [];
  for (const p of found) {
    const state = stateFor(country, p.state);
    // A town result names the town itself; anything smaller carries the town it's in. Counties and states are skipped.
    const city = p.type === "city" || p.type === "town" || p.type === "village" ? p.name : p.city;
    if (!city || (country === "US" && !state)) continue;
    const where = [city, state].filter(Boolean).join(", ");
    if (kind === "city") {
      // Towns can have several postal codes, so a city pick fills only the city and state.
      if (!seen.has(where)) picked.push({ id: String(p.osm_id ?? where), label: where, city, state: state ?? "", zip: null });
      seen.add(where);
      if (picked.length === 6) break;
      continue;
    }
    const street = p.housenumber && p.street ? `${p.housenumber} ${p.street}` : p.street;
    const zip = country === "US" ? (/^\d{5}/.test(p.postcode ?? "") ? p.postcode!.slice(0, 5) : null) : p.postcode && isPostalCode(p.postcode, country) ? p.postcode : null;
    const label = [street ?? (p.name !== city ? p.name : undefined), city, `${state ?? ""}${zip ? ` ${zip}` : ""}`.trim()].filter(Boolean).join(", ");
    if (seen.has(label)) continue;
    seen.add(label);
    picked.push({ id: String(p.osm_id ?? label), label, city, state: state ?? "", zip, street: p.housenumber ? street : undefined });
    if (picked.length === 5) break;
  }
  // A full US street address without a ZIP: ask the Census geocoder.
  if (country === "US") {
    await Promise.all(
      picked.map(async (r) => {
        if (r.zip || !r.street) return;
        r.zip = await censusZip(`${r.street}, ${r.city}, ${r.state}`);
        if (r.zip) r.label = `${r.label} ${r.zip}`;
      }),
    );
  }
  return picked.map((r) => ({ id: r.id, label: r.label, city: r.city, state: r.state, zip: r.zip }));
}

/** A place for the search box: "Rajkot" + "Gujarat, India". Coordinates when known (else looked up on search). */
export interface PlaceSuggestion {
  name: string;
  detail: string;
  label: string;
  kind: "country" | "state" | "city";
  lat?: number;
  lng?: number;
}

/** Built-in matches, found instantly: cities with a page, then states and countries. The searcher's country first. */
function localPlaces(q: string, country: string): PlaceSuggestion[] {
  const n = norm(q);
  const starts = (name: string) => norm(name).startsWith(n) || norm(name).split(" ").some((w) => w.startsWith(n) && n.length >= 3);
  const out: (PlaceSuggestion & { home: boolean })[] = [];
  for (const m of METROS) {
    if (!starts(m.city)) continue;
    const detail = [m.stateName === m.city ? "" : m.stateName, countryName(m.country)].filter(Boolean).join(", ");
    out.push({ name: m.city, detail, label: [m.city, detail].filter(Boolean).join(", "), kind: "city", lat: m.lat, lng: m.lng, home: m.country === country });
  }
  for (const [code, regions] of Object.entries(REGIONS)) {
    for (const [name] of regions) {
      if (!starts(name)) continue;
      const detail = countryName(code);
      out.push({ name, detail, label: `${name}, ${detail}`, kind: "state", home: code === country });
    }
  }
  for (const c of COUNTRIES) if (starts(c.name)) out.push({ name: c.name, detail: "Country", label: c.name, kind: "country", home: c.code === country });
  const order = { country: 0, city: 1, state: 2 };
  out.sort((a, b) => Number(b.home) - Number(a.home) || order[a.kind] - order[b.kind] || a.name.length - b.name.length);
  return out.slice(0, 5).map((p) => ({ name: p.name, detail: p.detail, label: p.label, kind: p.kind, lat: p.lat, lng: p.lng }));
}

/** Towns, cities, states and countries from the map, anywhere. */
async function photonPlaces(q: string): Promise<PlaceSuggestion[]> {
  const url = `https://photon.komoot.io/api/?lang=en&limit=12&layer=city&layer=state&layer=country&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`photon ${res.status}`);
  const body = (await res.json()) as { features?: { geometry?: { coordinates?: [number, number] }; properties?: PhotonProps & { country?: string } }[] };
  const out: PlaceSuggestion[] = [];
  for (const f of body.features ?? []) {
    const p = f.properties ?? {};
    const [lng, lat] = f.geometry?.coordinates ?? [];
    if (!p.name || typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const kind = p.type === "country" ? "country" : p.type === "state" ? "state" : "city";
    const detail = kind === "country" ? "Country" : [kind === "city" ? p.state : undefined, p.country].filter((x, i, a): x is string => !!x && x !== p.name && a.indexOf(x) === i).join(", ");
    const label = kind === "country" ? p.name : [p.name, detail].filter(Boolean).join(", ");
    out.push({ name: p.name, detail, label, kind, lat: Math.round(lat * 10_000) / 10_000, lng: Math.round(lng * 10_000) / 10_000 });
  }
  return out;
}

type IndiaPost = { Name?: string; Block?: string; Division?: string; District?: string; State?: string; Pincode?: string };

async function indiaPost(path: string): Promise<IndiaPost[]> {
  const res = await fetch(`https://api.postalpincode.in/${path}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`india post ${res.status}`);
  const body = (await res.json()) as { Status?: string; PostOffice?: IndiaPost[] | null }[];
  return body?.[0]?.PostOffice ?? [];
}

/** A city's postal codes (up to 40), or [] if they can't be found. */
async function cityCodes(country: string, city: string, state: string): Promise<string[]> {
  if (country === "US") {
    if (!US_STATES.some((s) => s.value === state)) return [];
    const res = await fetch(`https://api.zippopotam.us/us/${state.toLowerCase()}/${encodeURIComponent(city)}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`zippopotam ${res.status}`);
    const body = (await res.json()) as { places?: { "place name"?: string; "post code"?: string }[] };
    const exact = (body.places ?? []).filter((pl) => norm(pl["place name"]) === norm(city));
    return [...new Set(exact.map((pl) => pl["post code"] ?? "").filter((z) => /^\d{5}$/.test(z)))].sort();
  }
  if (country === "IN") {
    try {
      const c = norm(city);
      const offices = (await indiaPost(`postoffice/${encodeURIComponent(city)}`)).filter((o) => !state || norm(o.State) === norm(state));
      // Post offices in the city itself first; otherwise every office of the district by that name.
      const inCity = offices.filter((o) => norm(o.Name).startsWith(c) || norm(o.Block) === c || norm(o.Division) === c);
      const pick = inCity.length ? inCity : offices.filter((o) => norm(o.District) === c);
      return [...new Set(pick.map((o) => o.Pincode ?? "").filter((p) => isPostalCode(p, "IN")))].sort().slice(0, 40);
    } catch (e) {
      // One code from the map can be another part of the city's, so none is offered: the person types their own.
      console.warn("[geo] India Post can't be reached:", (e as Error).message);
      return [];
    }
  }
  // Elsewhere: the postal code the map gives for the town, when it has one.
  const found = await photon(`${city}${state ? `, ${state}` : ""}, ${countryName(country)}`, "city", country);
  const town = found.filter((p) => norm(p.name) === norm(city) && p.postcode && isPostalCode(p.postcode, country));
  return [...new Set(town.map((p) => p.postcode!))].slice(0, 10);
}

/** An Indian PIN code's city and state from the map (India Post's service is often down): the town most places with that PIN are in. */
async function pinFromMap(code: string): Promise<{ city: string; state: string } | null> {
  const votes = new Map<string, { n: number; city: string; state: string }>();
  for (const p of await photon(`${code} India`, "address", "IN")) {
    if (p.postcode !== code || !p.city || !p.state) continue;
    const key = `${norm(p.city)}|${norm(p.state)}`;
    votes.set(key, { city: p.city, state: stateFor("IN", p.state) ?? p.state, n: (votes.get(key)?.n ?? 0) + 1 });
  }
  const best = [...votes.values()].sort((a, b) => b.n - a.n)[0];
  return best ? { city: best.city, state: best.state } : null;
}

/** The city and state of a postal code, or null. */
async function placeOf(country: string, code: string): Promise<{ city: string; state: string } | null> {
  if (country === "IN") {
    let offices: IndiaPost[];
    try {
      offices = await indiaPost(`pincode/${encodeURIComponent(code)}`);
    } catch (e) {
      console.warn("[geo] India Post can't be reached:", (e as Error).message);
      return pinFromMap(code);
    }
    const o = offices[0];
    if (!o) return null;
    const city = o.Block && o.Block !== "NA" ? o.Block : (o.District ?? "");
    return city ? { city, state: stateFor("IN", o.State) ?? o.State ?? "" } : null;
  }
  // The UK and Canada are looked up by the first part of the code ("M1" of "M1 1AE", "K1A" of "K1A 0B1").
  const tries = [code.trim().toUpperCase()];
  if (country === "GB") tries.push(code.trim().split(/\s+/)[0].toUpperCase());
  if (country === "CA") tries.push(code.replace(/\s+/g, "").slice(0, 3).toUpperCase());
  let res: Response | null = null;
  for (const c of [...new Set(tries)]) {
    res = await fetch(`https://api.zippopotam.us/${country.toLowerCase()}/${encodeURIComponent(c)}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5000) });
    if (res.status !== 404) break;
  }
  if (!res || res.status === 404) return null;
  if (!res.ok) throw new Error(`zippopotam ${res.status}`);
  const body = (await res.json()) as { places?: { "place name"?: string; state?: string; "state abbreviation"?: string }[] };
  const pl = body.places?.[0];
  if (!pl?.["place name"]) return null;
  const state = country === "US" ? (pl["state abbreviation"] ?? "") : (stateFor(country, pl.state) ?? pl.state ?? "");
  return { city: pl["place name"], state };
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind");
  const rawCountry = (params.get("country") ?? DEFAULT_COUNTRY).toUpperCase();
  const country = isCountryCode(rawCountry) ? rawCountry : DEFAULT_COUNTRY;
  const limited = () => {
    const limit = rateLimit(`geo:${clientIp(request)}`, 60, 60_000);
    return limit.ok ? null : tooMany(limit.retryAfterSec);
  };

  if (kind === "zips") {
    const city = (params.get("city") ?? "").trim().slice(0, 80);
    const state = (params.get("state") ?? "").trim().slice(0, 80);
    if (!city) return json({ ok: true, zips: [] });
    const block = limited();
    if (block) return block;
    const key = `zips:${country}:${state.toLowerCase()}:${city.toLowerCase()}`;
    try {
      const zips = (cache.get(key) as string[] | undefined) ?? remember(key, await cityCodes(country, city, country === "US" ? state.toUpperCase() : state));
      return json({ ok: true, zips });
    } catch {
      return json({ ok: false, zips: null }, { status: 502 });
    }
  }

  if (kind === "point") {
    const q = (params.get("q") ?? "").trim().slice(0, 120);
    if (q.length < 2) return json({ ok: true, point: null });
    const block = limited();
    if (block) return block;
    const inCountry = params.get("country") && isCountryCode(rawCountry) ? rawCountry : undefined;
    try {
      return json({ ok: true, point: await pointOf(q, inCountry) });
    } catch {
      return json({ ok: false, point: null }, { status: 502 });
    }
  }

  if (kind === "near") {
    // "Use my location": the browser's coordinates → the town's name, so the box reads "Rajkot, Gujarat, India".
    const lat = Number(params.get("lat"));
    const lng = Number(params.get("lng"));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json({ ok: true, label: null });
    const block = limited();
    if (block) return block;
    const key = `near:${lat.toFixed(2)},${lng.toFixed(2)}`;
    if (cache.has(key)) return json({ ok: true, label: cache.get(key) });
    try {
      const res = await fetch(`https://photon.komoot.io/reverse?lang=en&lat=${lat}&lon=${lng}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`photon ${res.status}`);
      const body = (await res.json()) as { features?: { properties?: PhotonProps & { country?: string } }[] };
      const p = body.features?.[0]?.properties ?? {};
      const parts = [p.city ?? p.district ?? p.county, p.state, p.country].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
      return json({ ok: true, label: remember(key, parts.length ? parts.join(", ") : null) });
    } catch {
      return json({ ok: false, label: null }, { status: 502 });
    }
  }

  if (kind === "suggest") {
    // The search box's place suggestions, anywhere in the world: countries, states and cities.
    // from=list answers at once from the built-in lists; from=map asks the map, which can take a few seconds.
    const q = (params.get("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (q.length < 2) return json({ ok: true, places: [] });
    if (params.get("from") === "list") return json({ ok: true, places: localPlaces(q, country) });
    const block = limited();
    if (block) return block;
    const key = `suggest:${q.toLowerCase()}`;
    const hit = cache.get(key) as PlaceSuggestion[] | undefined;
    if (hit) return json({ ok: true, places: hit });
    try {
      return json({ ok: true, places: remember(key, await photonPlaces(q)) });
    } catch {
      return json({ ok: false, places: [] }, { status: 502 });
    }
  }

  if (kind === "place") {
    const code = (params.get("code") ?? "").trim().slice(0, 12);
    if (!isPostalCode(code, country)) return json({ ok: true, place: null });
    const block = limited();
    if (block) return block;
    const key = `place:${country}:${code.toUpperCase()}`;
    try {
      const place = cache.has(key) ? (cache.get(key) as { city: string; state: string } | null) : remember(key, await placeOf(country, code));
      return json({ ok: true, place });
    } catch {
      return json({ ok: false, place: null }, { status: 502 });
    }
  }

  const q = (params.get("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
  const what = kind === "city" ? "city" : "address";
  if (q.length < (what === "city" ? 2 : 3)) return json({ ok: true, results: [] });
  const block = limited();
  if (block) return block;
  const key = `${what}:${country}:${q.toLowerCase()}`;
  const hit = cache.get(key) as GeoResult[] | undefined;
  if (hit) return json({ ok: true, results: hit });
  try {
    return json({ ok: true, results: remember(key, await lookup(q, what, country)) });
  } catch {
    return json({ ok: false, error: "Address search isn't answering right now. Type your city, state and postal code instead.", results: [] }, { status: 502 });
  }
}
