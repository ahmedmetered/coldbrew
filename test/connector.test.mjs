import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.mjs";
import { signup } from "../src/auth.mjs";
import * as core from "../src/core.mjs";
import { processIncoming } from "../src/replies.mjs";
import { tools } from "../src/connector.mjs";
import { answer, howToStart } from "../src/mcp-stdio.mjs";
import { fetchOsm } from "../src/sources.mjs";
import { trustRootsOnly } from "../src/certs.mjs";

const OPT = "Se preferisci non ricevere altri messaggi, basta dirmelo.";
const GOOD = { subject: "le urgenze di domenica", body: "Sul vostro sito si legge che la domenica mattina rispondete alle urgenze. Quando arrivano due chiamate insieme mentre siete in studio, chi risponde alla seconda?", angle: "urgenze" };
function seed(db) {
  const uid = signup(db, "a@example.com", "correct horse battery");
  const camp = core.createCampaign(db, uid, { name: "Dentisti", language: "it", persona: { sender: "Ada", product: "Mimo", optout: OPT } });
  core.addProspects(db, uid, camp, ["Studio Uno", "Studio Due", "Studio Tre"].map((name, i) => ({ name, city: "Milano", website: `https://s${i}.example`, emails: [`info@s${i}.example`], source: "csv" })));
  const ids = db.prepare("SELECT id FROM prospects ORDER BY id").all().map(r => r.id);
  db.prepare("INSERT INTO facts (prospect_id, kind, text, source_url, fetched_at) VALUES (?, 'emergency', 'Urgenze anche la domenica mattina', 'https://s0.example', '')").run(ids[0]);
  return { uid, camp, ids };
}
function boot() {
  const db = openDb(":memory:"), s = seed(db), list = tools(db, () => s.uid, { osmFetch: async (_, o) => (/Nowhere/.test(decodeURIComponent(o.body)) ? { ok: false, status: 504 } : { ok: true, json: async () => ({ elements: [1, 2].map(id => ({ type: "node", id, tags: { name: `Studio Nuovo ${id}`, website: `https://n${id}.example`, email: `info@n${id}.example` } })) }) }), siteFetch: async u => (/robots/.test(u) ? { ok: false, status: 404 } : { ok: true, status: 200, url: u, headers: { get: () => "text/html" }, text: async () => "<h1>Studio dentistico dal 1998 a Milano</h1>" }) });
  return { db, ...s, list, call: async (name, args = {}) => { const r = (await answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { tools: list })).result; let data = r.content[0].text; try { data = JSON.parse(data); } catch {} return { bad: !!r.isError, data }; } };
}

test("writes a draft that waits for approval; a draft that breaks a rule is not saved", async () => {
  const s = boot(), [a, b] = s.ids, ready = (await s.call("find_businesses", { show: "ready_to_write" })).data; assert.deepEqual(ready.businesses.map(x => x.business_id), [a]);
  const prep = (await s.call("prepare_message", { business_id: a })).data; assert.equal(prep.message, 1); assert.match(prep.brief, /Urgenze anche la domenica/);
  const bad = await s.call("save_draft", { business_id: a, subject: "Quick question", body: "Mimo gestisce 400 clienti! Vi interessa?" }); assert.ok(bad.bad); assert.match(bad.data, /Mimo/); assert.equal(s.db.prepare("SELECT COUNT(*) n FROM drafts").get().n, 0);
  const ok = await s.call("save_draft", { business_id: a, ...GOOD }); assert.equal(ok.bad, false, JSON.stringify(ok.data)); assert.ok(ok.data.saved_text.endsWith(OPT), "the opt-out line is added");
  const d = core.getDraft(s.db, s.uid, ok.data.draft_id); assert.equal(d.status, "draft"); assert.equal(d.ai, true);
  assert.match((await s.call("save_draft", { business_id: a, ...GOOD })).data, /already written/);
  assert.equal((await s.call("revise_draft", { draft_id: d.id, body: GOOD.body.replace("due", "tre") })).bad, false);
  core.approveDraft(s.db, s.uid, d.id); assert.match((await s.call("revise_draft", { draft_id: d.id, body: GOOD.body })).data, /approved/); assert.equal(core.getDraft(s.db, s.uid, d.id).status, "approved", "an approval is never undone");
  assert.match((await s.call("prepare_message", { business_id: b })).data, /read_website/); assert.ok((await s.call("read_website", { business_id: b })).data.facts.length); assert.equal((await s.call("prepare_message", { business_id: b })).data.message, 1);
});

test("follow-ups only when due, never after a reply, never to the do-not-contact list", async () => {
  const s = boot(), [a, b] = s.ids, id = (await s.call("save_draft", { business_id: a, ...GOOD })).data.draft_id; core.approveDraft(s.db, s.uid, id); core.markSent(s.db, s.uid, id);
  assert.match((await s.call("prepare_message", { business_id: a })).data, /not due/);
  s.db.prepare("UPDATE drafts SET sent_at = ?").run(new Date(Date.now() - 6 * 864e5).toISOString()); assert.equal((await s.call("follow_ups_due")).data.due.length, 1);
  const p2 = (await s.call("prepare_message", { business_id: a })).data; assert.equal(p2.message, 2); assert.equal(p2.already_sent.length, 1);
  processIncoming(s.db, s.uid, { prospectId: a, extId: "x", text: "Quanto tempo serve?" }); assert.match((await s.call("save_draft", { business_id: a, ...GOOD })).data, /answered/);
  core.setDoNotContact(s.db, s.uid, b, "asked by phone"); for (const [t, x] of [["prepare_message", {}], ["save_draft", GOOD], ["read_website", {}]]) assert.match((await s.call(t, { business_id: b, ...x })).data, /do-not-contact/);
  assert.ok(!(await s.call("find_businesses")).data.businesses.some(x => x.business_id === b)); assert.ok(!s.list.some(t => /approve|send|sent|delete|discard|allow/.test(t.name)));
  const other = signup(s.db, "b@example.com", "another long password"), theirs = tools(s.db, () => other); await assert.rejects(async () => theirs.find(t => t.name === "read_business").run({ business_id: a }), /no business/);
  assert.match((await s.call("results")).data.note, /too few/); assert.equal((await s.call("add_note", { business_id: a, note: "hi" })).data.notes, "hi");
});

test("searches the map for new businesses, only into the person's own campaign", async () => {
  const s = boot(), go = (more = {}) => s.call("search_map", { campaign_id: s.camp, category: "dentist", town: "Monza", ...more });
  core.suppress(s.db, s.uid, "email", "info@n2.example", "asked"); const r = (await go()).data; assert.equal(r.found, 2); assert.equal(r.added, 1); assert.equal(r.on_the_do_not_contact_list, 1);
  assert.equal((await s.call("find_businesses", { search: "Nuovo" })).data.total, 1); assert.equal((await go()).data.added, 0, "searching again adds nothing twice");
  for (const x of [{ campaign_id: 999 }, { category: "bank" }, { town: " " }, { town: "Nowhere" }]) assert.ok((await go(x)).bad, JSON.stringify(x));
  assert.equal((await go()).bad, false, "a failed search does not block the next one");
});

test("the map search says what each server answered, and uses the second when the first is down", async () => {
  const page = { ok: true, json: async () => JSON.parse("<html>") }; let n = 0;
  await assert.rejects(fetchOsm("dentist", "Monza", async () => n++ ? { ok: false, status: 504 } : page), /private\.coffee answered with an error page; overpass-api\.de answered 504/);
  n = 0; assert.equal((await fetchOsm("dentist", "Monza", async () => n++ ? { ok: true, json: async () => ({ elements: [{ type: "node", id: 1, tags: { name: "Uno" } }] }) } : page)).length, 1);
  assert.equal(trustRootsOnly({}), false, "certificates are left alone unless the AI app asked for the system's");
});

test("the real program answers over stdin and stdout from another folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coldbrew-mcp-")), file = path.join(dir, "app.db"), db = openDb(file); seed(db);
  const { args } = howToStart(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/mcp.mjs"), db, { account: "a@example.com", dbFile: file, resolve: path.resolve });
  const msgs = await new Promise((done, fail) => { const p = spawn(process.execPath, args, { cwd: os.tmpdir() }); let out = "", err = ""; p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d); p.on("close", () => { try { done(out.trim().split("\n").map(l => JSON.parse(l))); } catch { fail(new Error(out + err)); } });
    p.stdin.end([{ id: 1, method: "initialize", params: {} }, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }, { id: 3, method: "tools/call", params: { name: "overview" } }].map(m => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n").join("")); });
  assert.equal(msgs.length, 3); assert.equal(msgs[0].result.serverInfo.name, "coldbrew"); assert.equal(msgs[1].result.tools.length, 12); assert.equal(JSON.parse(msgs[2].result.content[0].text).campaigns[0].businesses, 3); db.close();
});
