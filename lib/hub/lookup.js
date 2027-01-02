"use strict";
// What the model on a call can look up (livecall.js). The weather comes from MET Norway. The rest comes from the agent's web
// search (lib/mcp/web.js), or the one chosen with `arcflare phone search`, and from Wikipedia when that gives nothing: it asks for a captcha when it is used a lot.
const web = require("../mcp/web");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NONE = "The search is not available right now. Answer from what you know, and say that it may be out of date. Do not offer to look again.";

async function json(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { "User-Agent": "arcflare-cli (https://arcflare.net)" }, signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered HTTP ${r.status}`);
  return r.json();
}
const wiki = (q, fetchImpl) => json("https://en.wikipedia.org/w/api.php?" + new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...q }), fetchImpl);

/** Now, and the highest and lowest of the rest of today and of tomorrow (days in UTC), for a place that Wikipedia knows. */
async function weather(place, fetchImpl) {
  const w = await wiki({ generator: "search", gsrsearch: place, gsrlimit: "5", prop: "coordinates" }, fetchImpl);
  const at = (w.query?.pages || []).sort((a, b) => a.index - b.index).find((p) => p.coordinates);
  if (!at) return "";
  const { lat, lon } = at.coordinates[0];
  const f = await json(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`, fetchImpl);
  const all = f.properties.timeseries, now = all[0].data;
  const sky = (d) => ((d.next_1_hours || d.next_6_hours || d.next_12_hours)?.summary.symbol_code || "unknown").replace(/_(day|night|polartwilight)$/, "");
  const days = [...new Set(all.map((t) => t.time.slice(0, 10)))].slice(0, 2).map((day, i) => {
    const t = all.filter((x) => x.time.startsWith(day)), c = t.map((x) => x.data.instant.details.air_temperature);
    return `${i ? day : "The rest of today"}: ${Math.min(...c)} to ${Math.max(...c)} degrees Celsius, ${[...new Set(t.map((x) => sky(x.data)))].slice(0, 4).join(", then ")}`;
  });
  const d = now.instant.details;
  return `Weather in ${at.title}, from MET Norway. Now: ${d.air_temperature} degrees Celsius, ${sky(now)}, wind ${d.wind_speed} metres per second. ${days.join(". ")}.`;
}

/** What Wikipedia's page of current events has for today and yesterday. */
async function news(now, fetchImpl) {
  const days = await Promise.all([0, 1].map(async (n) => {
    const d = new Date(now - n * 86400_000);
    const day = `${d.getUTCFullYear()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
    const w = await wiki({ action: "parse", page: `Portal:Current events/${day}`, prop: "text", disableeditsection: "1" }, fetchImpl);
    const text = web.htmlToText(w.parse?.text || "").text.replace(/\s+/g, " ").replace(/^.*?edit[ -]+history[ -]+watch\s*/, "");
    return text && `${day}: ${text.slice(0, 2000)}`;
  }));
  return days.filter(Boolean).join("\n");
}

/** The model likes to add today's date, and that finds pages about the year instead of the newest ones. */
function undated(words, now) {
  const year = new Date(now).getFullYear();
  return words.replace(new RegExp(`\\b((${MONTHS.join("|")})( \\d{1,2})?,? )?${year}\\b`, "gi"), " ").replace(/\s+/g, " ").trim() || words;
}

async function encyclopedia(words, fetchImpl) {
  const w = await wiki({ generator: "search", gsrsearch: words, gsrlimit: "3", prop: "extracts", exintro: "1", explaintext: "1", exlimit: "max" }, fetchImpl);
  return (w.query?.pages || []).sort((a, b) => a.index - b.index).map((p) => `${p.title}: ${String(p.extract || "").replace(/\s+/g, " ").slice(0, 900)}`).join("\n");
}

/** Never throws, and is done before the call stops waiting (12 seconds, look_up in livecall.py): the answer is read out loud. */
async function lookUp(words, { fetchImpl = fetch, search = web.search, searchUrl, now = Date.now(), limitMs = 11_000 } = {}) {
  words = undated(words, now);
  const place = /\b(weather|forecast|temperature|rain|snow)\b/i.test(words) && words.replace(/\b(what['’]?s?|how['’]?s?|like|weather|forecast|temperature|rain(ing)?|snow(ing)?|today|tonight|tomorrow|now|current|in|for|at|the|will|it|is|\d{4})\b/gi, " ").replace(/\s+/g, " ").trim();
  const tries = [
    () => (place ? weather(place, fetchImpl) : ""),
    () => within(searchUrl ? 7000 : 4000, search(words, { limit: 5, searchUrl })).then((hits) => hits.map((h) => `${h.title}: ${h.snippet}`.slice(0, 1000)).join("\n")),
    () => (/\b(news|headlines)\b/i.test(words) ? news(now, fetchImpl) : ""),
    async () => {
      const text = await encyclopedia(words, fetchImpl);
      return text && `From Wikipedia, which can be behind the news: when this does not answer the question, say so.\n${text}`;
    },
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
