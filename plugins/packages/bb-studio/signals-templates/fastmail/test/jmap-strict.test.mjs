// The fake Fastmail is as strict as the real one about Email/get: these pin the request the mail
// source sends to forms Fastmail accepts (a sync once failed live with invalidArguments on
// header:List-Unsubscribe:asText, which the old fake accepted).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Jmap } from "../lib/jmap.mjs";
import { EMAIL_PROPERTIES, MailSync } from "../lib/mail.mjs";
import { createMock, validEmailProperty } from "./mock-fastmail.mjs";

let mock;
before(async () => { mock = await createMock({ maxObjectsInGet: 3 }); });
after(() => mock.close());

const connect = async () => {
  const jmap = new Jmap({ sessionUrl: mock.sessionUrl, token: mock.token });
  await jmap.connect();
  return jmap;
};

test("header forms follow RFC 8621 §4.1.2", () => {
  assert.equal(validEmailProperty("header:List-Unsubscribe:asText"), false);
  assert.equal(validEmailProperty("header:List-Unsubscribe"), true);
  assert.equal(validEmailProperty("header:List-Unsubscribe:asURLs"), true);
  assert.equal(validEmailProperty("header:List-Id:asText"), true);
  assert.equal(validEmailProperty("header:From:asText"), false);
  assert.equal(validEmailProperty("header:From:asAddresses:all"), true);
  assert.equal(validEmailProperty("header:X-Custom:asText"), true);
  assert.equal(validEmailProperty("header:X-Custom:asRaw"), false);
  assert.equal(validEmailProperty("header:X-Custom:asNonsense"), false);
  assert.equal(validEmailProperty("bodyText"), false);
  for (const p of EMAIL_PROPERTIES) assert.ok(validEmailProperty(p), p);
});

test("the old request is rejected with the argument named, and the error says which", async () => {
  const jmap = await connect();
  const old = EMAIL_PROPERTIES.map((p) => (p === "header:List-Unsubscribe" ? "header:List-Unsubscribe:asText" : p));
  mock.addEmail({ id: "J1" });
  await assert.rejects(jmap.one("Email/get", { ids: ["J1"], properties: old }), (err) => {
    assert.equal(err.type, "invalidArguments");
    assert.match(err.message, /^Email\/get: invalidArguments \[properties\[\d+:header:List-Unsubscribe:asText\]\]$/);
    return true;
  });
  const { list } = await jmap.one("Email/get", { ids: ["J1"], properties: EMAIL_PROPERTIES });
  assert.equal(list.length, 1);
});

test("gets are batched to the session's maxObjectsInGet", async () => {
  const jmap = await connect();
  assert.equal(jmap.maxObjectsInGet, 3);
  await assert.rejects(jmap.one("Email/get", { ids: ["a", "b", "c", "d"] }), /requestTooLarge/);
  const state = await new MailSync({ jmap, cache: { read: (d) => d, write() {} }, settings: {}, log() {} }).currentState();
  for (let i = 0; i < 7; i++) mock.addEmail({ id: `B${i}`, threadId: "T-batch" });
  const sync = new MailSync({ jmap, cache: { read: (d) => d, write() {} }, settings: {}, log() {} });
  const before = mock.stats.emailGets.length;
  const { events } = await sync.changes(state);
  assert.deepEqual(events.map((e) => e.id).sort(), [...Array(7).keys()].map((i) => `mail:B${i}`).sort());
  const gets = mock.stats.emailGets.slice(before);
  assert.ok(gets.every((g) => g.ids <= 3));
  assert.equal(gets.filter((g) => g.properties.includes("subject")).reduce((n, g) => n + g.ids, 0), 7);
});
