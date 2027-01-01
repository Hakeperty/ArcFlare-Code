"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { lookUp } = require("../lib/hub/lookup");

const captcha = async () => { throw new Error("captcha"); };
const step = (time, t, code) => ({ time, data: { instant: { details: { air_temperature: t, wind_speed: 7 } }, next_1_hours: { summary: { symbol_code: code } } } });
const web = (asked) => async (url) => {
  asked.push(decodeURIComponent(url).replace(/\+/g, " "));
  const json = async () => url.includes("met.no")
    ? { properties: { timeseries: [step("2027-01-01T20:00:00Z", 23, "fair_night"), step("2027-01-01T23:00:00Z", 21, "cloudy"), step("2027-01-02T12:00:00Z", 26, "fair_day")] } }
    : url.includes("coordinates") ? { query: { pages: [{ index: 2, title: "Praia", coordinates: [{ lat: 14.9177, lon: -23.5092 }] }, { index: 1, title: "A song" }] } }
      : url.includes("action=parse") ? { parse: { text: "<div>January 1 <ul><li>edit</li><li>history</li><li>watch</li></ul><ul><li>Something  happened.</li></ul></div>" } }
        : { query: { pages: [{ index: 1, title: "Formula One", extract: "Something  happened." }] } };
  return { ok: true, json };
};

test("weather: the place from Wikipedia, the forecast from MET Norway", async () => {
  const asked = [];
  await lookUp("what's the weather like in Praia", { fetchImpl: web(asked), search: captcha });
  assert.match(asked.splice(0)[0], /gsrsearch=Praia&/);
  const t = await lookUp("weather in Praia today", { fetchImpl: web(asked), search: captcha });
  assert.match(asked[0], /gsrsearch=Praia&/);
  assert.match(asked[1], /lat=14\.918&lon=-23\.509/);
  assert.match(t, /Praia, from MET Norway\. Now: 23 degrees Celsius, fair, wind 7 [\s\S]*The rest of today: 21 to 23 [\s\S]*fair, then cloudy[\s\S]*2027-01-02: 26/);
});

test("other words: the web search first, then Wikipedia, and a plain sentence when nothing answers", async () => {
  assert.match(await lookUp("formula one winner", { search: async () => [{ title: "Race", snippet: "Won by A." }], fetchImpl: captcha }), /Race: Won by A\./);
  assert.match(await lookUp("formula one winner", { search: captcha, fetchImpl: web([]) }), /can be behind the news[\s\S]*Formula One: Something happened\./);
  const asked = [];
  assert.match(await lookUp("news today", { search: captcha, fetchImpl: web(asked), now: Date.UTC(2027, 0, 1, 20) }), /2027 January 1: -? ?Something happened/);
  assert.match(asked.join(), /2027 January 1[\s\S]*2026 December 31/);
  const t = await lookUp("news", { search: captcha, fetchImpl: captcha });
  assert.match(t, /not available right now/);
  assert.doesNotMatch(t, /captcha/);
});

test("today's date is left out of the words", async () => {
  const asked = [], search = async (w) => { asked.push(w); return [{ title: "A", snippet: "b" }]; }, now = Date.UTC(2027, 0, 1, 12);
  for (const w of ["newest Qwen model 2027", "Formula One winner January 1 2027", "World Cup 2022 winner", "2027"]) await lookUp(w, { search, now });
  assert.deepStrictEqual(asked, ["newest Qwen model", "Formula One winner", "World Cup 2022 winner", "2027"]);
});

test("a search that hangs does not hold up the call", async () => {
  assert.match(await lookUp("news", { search: () => new Promise(() => {}), fetchImpl: captcha, limitMs: 50 }), /not available right now/);
});
