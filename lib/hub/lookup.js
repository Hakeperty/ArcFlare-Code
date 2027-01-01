"use strict";
// What the model on a call can look up (livecall.js). The weather comes from MET Norway. The rest comes from the agent's web
// search (lib/mcp/web.js), and from Wikipedia when that gives nothing: it asks for a captcha when it is used a lot.
const web = require("../mcp/web");

const NONE = "The search is not available right now. Answer from what you know, and say that it may be out of date. Do not offer to look again.";

async function json(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { "User-Agent": "arcflare-cli (https://arcflare.net)" }, signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered HTTP ${r.status}`);
  return r.json();
}
const wiki = (q, fetchImpl) => json("https://en.wikipedia.org/w/api.php?" + new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...q }), fetchImpl);

/** Now, and today's and tomorrow's highest and lowest, for a place that Wikipedia knows. */
async function weather(place, fetchImpl) {
  const w = await wiki({ generator: "search", gsrsearch: place, gsrlimit: "5", prop: "coordinates" }, fetchImpl);
  const at = (w.query?.pages || []).sort((a, b) => a.index - b.index).find((p) => p.coordinates);
  if (!at) return "";
  const { lat, lon } = at.coordinates[0];
  const f = await json(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`, fetchImpl);
  const all = f.properties.timeseries, now = all[0].data;
  const sky = (d) => ((d.next_1_hours || d.next_6_hours || d.next_12_hours)?.summary.symbol_code || "unknown").replace(/_(day|night|polartwilight)$/, "");
  const days = [...new Set(all.map((t) => t.time.slice(0, 10)))].slice(0, 2).map((day) => {
    const t = all.filter((x) => x.time.startsWith(day)), c = t.map((x) => x.data.instant.details.air_temperature);
    return `${day}: ${Math.min(...c)} to ${Math.max(...c)} degrees Celsius, ${[...new Set(t.map((x) => sky(x.data)))].slice(0, 4).join(", then ")}`;
  });
  const d = now.instant.details;
  return `Weather in ${at.title}, from MET Norway. Now: ${d.air_temperature} degrees Celsius, ${sky(now)}, wind ${d.wind_speed} metres per second. ${days.join(". ")}.`;
}

/** What Wikipedia's page of current events has for today and yesterday. */
async function news(now, fetchImpl) {
  const days = await Promise.all([0, 1].map(async (n) => {
    const d = new Date(now - n * 86400_000);
    const titles = `Portal:Current events/${d.getUTCFullYear()} ${d.toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${d.getUTCDate()}`;
    const w = await wiki({ titles, prop: "extracts", explaintext: "1" }, fetchImpl);   // one page each: Wikipedia gives one full text at a time
    const text = w.query?.pages?.[0]?.extract;
    return text ? `${titles.split("/")[1]}: ${text.replace(/\s+/g, " ").slice(0, 1500)}` : "";
  }));
  return days.filter(Boolean).join("\n");
}

async function encyclopedia(words, fetchImpl) {
  const w = await wiki({ generator: "search", gsrsearch: words, gsrlimit: "3", prop: "extracts", exintro: "1", explaintext: "1", exlimit: "max" }, fetchImpl);
  return (w.query?.pages || []).sort((a, b) => a.index - b.index).map((p) => `${p.title}: ${String(p.extract || "").replace(/\s+/g, " ").slice(0, 900)}`).join("\n");
}

/** Never throws, and is done before the call stops waiting (12 seconds, look_up in livecall.py): the answer is read out loud. */
async function lookUp(words, { fetchImpl = fetch, search = web.search, now = Date.now(), limitMs = 11_000 } = {}) {
  const place = /\b(weather|forecast|temperature|rain|snow)\b/i.test(words) && words.replace(/\b(weather|forecast|temperature|rain(ing)?|snow(ing)?|today|tonight|tomorrow|now|current|in|for|at|the|will|it|is|\d{4})\b/gi, " ").replace(/\s+/g, " ").trim();
  const tries = [
    () => (place ? weather(place, fetchImpl) : ""),
    () => within(4000, search(words, { limit: 5 })).then((hits) => hits.map((h) => `${h.title}: ${h.snippet}`.slice(0, 500)).join("\n")),
    () => (/\b(news|headlines)\b/i.test(words) ? news(now, fetchImpl) : ""),
    () => encyclopedia(words, fetchImpl),
  ];
  const first = async () => {
    for (const t of tries) {
      try { const text = await t(); if (text) return web.UNTRUSTED + "\n" + text; } catch { /* the next one */ }
    }
    return NONE;
  };
  return within(limitMs, first()).catch(() => NONE);
}

function within(ms, promise) {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error("too slow")), ms); })]).finally(() => clearTimeout(timer));
}

module.exports = { lookUp };
