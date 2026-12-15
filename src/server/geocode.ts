import "server-only";
import { countryName } from "@/lib/location";
import { isPostalCode } from "@/lib/postal";
import { db } from "./db";

/*
 * Map coordinates for places outside the built-in US list, from Photon (OpenStreetMap; free, no key).
 * Used so "tutors near me" works in every country: a tutor's city gets coordinates when they save it,
 * and a place typed into search is turned into a point. Nothing about the person is sent: only the
 * place name.
 */

export interface Point {
  lat: number;
  lng: number;
  label: string;
}

const cache = new Map<string, Point | null>();

/** The best match for a place name ("Rajkot, Gujarat"), optionally inside one country (ISO code). */
export async function pointOf(place: string, country?: string): Promise<Point | null> {
  const q = place.trim().replace(/\s+/g, " ").slice(0, 120);
  if (q.length < 2) return null;
  const key = `${country ?? "*"}:${q.toLowerCase()}`;
  if (cache.has(key)) return cache.get(key)!;
  const url = `https://photon.komoot.io/api/?lang=en&limit=8&q=${encodeURIComponent(country ? `${q}, ${countryName(country)}` : q)}`;
  const res = await fetch(url, { headers: { "User-Agent": "TutorLink/1.0 (place lookup)" }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`photon ${res.status}`);
  const body = (await res.json()) as { features?: { geometry?: { coordinates?: [number, number] }; properties?: { name?: string; city?: string; district?: string; county?: string; state?: string; country?: string; countrycode?: string; type?: string } }[] };
  const hits = (body.features ?? []).filter((f) => Array.isArray(f.geometry?.coordinates) && (!country || f.properties?.countrycode === country));
  // Towns and cities first: they're what people mean by "near".
  const best = hits.find((f) => ["city", "town", "village", "district", "county"].includes(f.properties?.type ?? "")) ?? hits[0];
  let point: Point | null = null;
  if (best) {
    const [lng, lat] = best.geometry!.coordinates!;
    const p = best.properties ?? {};
    const uniq = (xs: (string | undefined)[]) => xs.filter((x, i, a) => x && a.indexOf(x) === i).join(", ");
    // A postal code reads as the code and its town ("380015 · Ahmedabad, Gujarat"), not a building that carries it.
    const label =
      country && /\d/.test(q) && isPostalCode(q, country)
        ? `${q.toUpperCase()} · ${uniq([p.city ?? p.district ?? p.county, p.state]) || countryName(country)}`
        : uniq([p.name ?? p.city, p.state, p.country]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) point = { lat: Math.round(lat * 10_000) / 10_000, lng: Math.round(lng * 10_000) / 10_000, label: label || q };
  }
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  cache.set(key, point);
  return point;
}

/** Gives a job outside the US the coordinates of its city, so tutors nearby find it by distance. */
export async function placeJob(requirementId: string): Promise<boolean> {
  const d = await db();
  const r = await d.findOne<{ country: string | null; city: string | null; state: string | null; lat?: number | null }>("requirements", { id: requirementId }, { projection: { country: 1, city: 1, state: 1, lat: 1 } });
  if (!r || !r.country || r.country === "US" || !r.city || r.lat != null) return false;
  try {
    const p = await pointOf(`${r.city}${r.state ? `, ${r.state}` : ""}`, r.country);
    if (!p) return false;
    await d.updateOne("requirements", { id: requirementId, city: r.city, state: r.state }, { $set: { lat: p.lat, lng: p.lng } });
    return true;
  } catch (e) {
    console.warn("[geocode] couldn't place job", requirementId, (e as Error)?.message);
    return false;
  }
}

/** Gives a tutor outside the US the coordinates of their city (US tutors are placed offline already). */
export async function placeTutor(tutorId: string): Promise<boolean> {
  const d = await db();
  const t = await d.findOne<{ country: string | null; city: string | null; state: string | null }>("tutors", { id: tutorId }, { projection: { country: 1, city: 1, state: 1 } });
  if (!t || !t.country || t.country === "US" || !t.city) return false;
  try {
    const p = await pointOf(`${t.city}${t.state ? `, ${t.state}` : ""}`, t.country);
    if (!p) return false;
    await d.updateOne("tutors", { id: tutorId }, { $set: { lat: p.lat, lng: p.lng } });
    return true;
  } catch (e) {
    console.warn("[geocode] couldn't place tutor", tutorId, (e as Error)?.message);
    return false;
  }
}
