import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db.mjs";
import { signup } from "../src/auth.mjs";
import * as core from "../src/core.mjs";
import { processIncoming } from "../src/replies.mjs";
import { tools } from "../src/connector.mjs";
import { answer } from "../src/mcp-stdio.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coldbrew-manage-")), OPT = "Se preferisci non ricevere altri messaggi, basta dirmelo.";
const GOOD = { subject: "le urgenze di domenica", body: "Sul vostro sito si legge che la domenica mattina rispondete alle urgenze. Quando arrivano due chiamate insieme mentre siete in studio, chi risponde alla seconda?" };
function boot(more = {}) {
  const db = openDb(":memory:"), uid = signup(db, "a@example.com", "correct horse battery"), other = signup(db, "b@example.com", "another long password");
  const camp = core.createCampaign(db, uid, { name: "Dentisti", vertical: "dentist", language: "it", persona: { sender: "Ada", product: "Mimo", optout: OPT, claims: ["Uno"] }, filters: { drop: "bank" } });
  core.addProspects(db, uid, camp, ["Uno", "Due", "Tre"].map((n, i) => ({ name: `Studio ${n}`, category: "dentist", city: i ? "Monza" : "Milano", website: `https://s${i}.example`, emails: [`info@s${i}.example`], source: "csv" })));
  const ids = db.prepare("SELECT id FROM prospects ORDER BY id").all().map(r => r.id); for (const id of ids) db.prepare("INSERT INTO facts (prospect_id, kind, text, source_url, fetched_at) VALUES (?, 'emergency', 'Urgenze anche la domenica mattina', 'https://s0.example', '')").run(id);
  const list = tools(db, () => uid, { outDir: path.join(dir, "out"), ...more });
  const call = async (name, args = {}) => { const r = (await answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { tools: list })).result; let data = r.content[0].text; try { data = JSON.parse(data); } catch {} return { bad: !!r.isError, data }; };
  const s = { db, uid, other, camp, ids, list, ok: async (n, a) => { const r = await call(n, a); assert.equal(r.bad, false, `${n}: ${JSON.stringify(r.data)}`); return r.data; }, no: async (n, a, re = /./) => { const r = await call(n, a); assert.ok(r.bad, `${n} should refuse ${JSON.stringify(a)}`); assert.match(String(r.data), re); } };
  s.draft = async id => (await s.ok("save_draft", { business_id: id, ...GOOD })).draft_id; s.status = id => core.getDraft(db, uid, id).status; return s;
}

test("approval needs a second call with the code for exactly the text that was shown", async () => {
  const s = boot(), [a, b] = [await s.draft(s.ids[0]), await s.draft(s.ids[1])], first = await s.ok("approve_drafts", { draft_ids: [a, b] });
  assert.equal(first.done, false); assert.deepEqual(first.messages_to_approve.map(m => m.business), ["Studio Uno", "Studio Due"]); assert.ok(first.messages_to_approve[0].body.includes(OPT), "the whole text is shown"); assert.equal(s.status(a), "draft");
  await s.no("approve_drafts", { draft_ids: [a], confirm: first.confirm }, /Nothing was done/); await s.ok("revise_draft", { draft_id: b, body: GOOD.body.replace("due", "tre") }); await s.no("approve_drafts", { draft_ids: [a, b], confirm: first.confirm }, /Nothing was done/); assert.equal(s.status(a), "draft");
  await s.no("mark_sent", { draft_ids: [a] }, /Only approved/); assert.equal((await s.ok("ready_to_send")).total, 0);
  const again = await s.ok("approve_drafts", { draft_ids: [a, b] }); assert.equal((await s.ok("approve_drafts", { draft_ids: [a, b], confirm: again.confirm })).approved.length, 2);
  const out = await s.ok("ready_to_send"); assert.equal(out.total, 2); assert.equal(out.messages[0].to, "info@s0.example"); assert.match(out.messages[0].open_in_mail_app, /^mailto:info%40s0/);
  await s.no("revise_draft", { draft_id: a, body: GOOD.body }, /change_approved/); await s.ok("revise_draft", { draft_id: a, body: GOOD.body.replace("due", "tre"), change_approved: true }); assert.equal(s.status(a), "draft", "a changed message needs a new approval"); await s.no("mark_sent", { draft_ids: [a, b] }); assert.equal(s.status(b), "approved", "all or nothing");
  await s.ok("mark_sent", { draft_ids: [b] }); assert.equal(s.status(b), "sent"); await s.no("discard_drafts", { draft_ids: [b] }); await s.ok("discard_drafts", { draft_ids: [a] }); assert.equal(s.status(a), "discarded");
  const c = await s.draft(s.ids[2]); s.db.prepare("UPDATE drafts SET body = 'Mimo ha 400 clienti!' WHERE id = ?").run(c); await s.no("approve_drafts", { draft_ids: [c] }, /break a rule/); await s.no("approve_drafts", { draft_ids: [] }); await s.no("approve_drafts", { draft_ids: [999] });
});

test("campaigns are created, changed one field at a time, and deleted only after a confirmation", async () => {
  const s = boot(), c = await s.ok("create_campaign", { name: "Bar", looking_for: "bar", place: "Lecco", language: "it", sender: "Ada", allowed_claims: ["Vero"], need_website: true }); assert.deepEqual(c.still_missing, ["offer", "opt_out_line"]); assert.deepEqual(c.allowed_claims, ["Vero"]);
  const u = await s.ok("update_campaign", { campaign_id: s.camp, offer: "Agenda", status: "paused" }); assert.deepEqual(u.now, { status: "paused", offer: "Agenda" }); const r = await s.ok("read_campaign", { campaign_id: s.camp }); assert.deepEqual([r.sender, r.allowed_claims, r.opt_out_line, r.drop_categories, r.name], ["Ada", ["Uno"], OPT, "bank", "Dentisti"]);
  await s.no("update_campaign", { campaign_id: s.camp }); await s.no("update_campaign", { campaign_id: s.camp, opt_out_line: " " }, /opt-out/); await s.no("update_campaign", { campaign_id: s.camp, name: "" }); await s.no("read_campaign", { campaign_id: 999 });
  const ask = await s.ok("delete_campaign", { campaign_id: s.camp }); assert.equal(ask.this_would_delete.businesses, 3); await s.draft(s.ids[0]); await s.no("delete_campaign", { campaign_id: s.camp, confirm: ask.confirm }, /Nothing was done/);
  await s.ok("delete_campaign", { campaign_id: s.camp, confirm: (await s.ok("delete_campaign", { campaign_id: s.camp })).confirm }); assert.equal(s.db.prepare("SELECT COUNT(*) n FROM prospects").get().n, 0);
});

test("businesses are added, imported, corrected and deleted", async () => {
  const s = boot(), add = (businesses, more = {}) => ({ campaign_id: s.camp, businesses, ...more });
  const r = await s.ok("add_businesses", add([{ name: "Nuovo", emails: ["Info@nuovo.example"], phones: ["039 123456"] }, { name: "Banca", category: "bank" }, { name: "Studio Uno", website: "https://s0.example" }])); assert.deepEqual([r.added, r.left_out_by_the_campaign_filters, r.already_there], [1, 1, 1]);
  await s.no("add_businesses", add([])); await s.no("add_businesses", add([{ city: "x" }]), /businesses\[0\]\.name/); await s.no("add_businesses", add([{ name: "x", emails: ["nope"] }]), /Not an email/);
  const file = path.join(dir, "list.csv"); fs.writeFileSync(file, "name,city,email\nDa File,Lodi,ciao@file.example\n"); assert.equal((await s.ok("import_csv", { campaign_id: s.camp, file })).added, 1); await s.no("import_csv", { campaign_id: s.camp, file: "list.csv" }, /full path/); await s.no("import_csv", { campaign_id: s.camp, file: path.join(dir, "secret.key") }, /\.csv/);
  const u = await s.ok("update_business", { business_id: s.ids[0], city: "Como", emails: [], status: "Meeting" }); assert.deepEqual([u.city, u.emails, u.reach_by, u.status, u.name], ["Como", 0, "no contact found", "Meeting", "Studio Uno"]); await s.no("update_business", { business_id: s.ids[0] });
  assert.equal((await s.ok("find_businesses", { city: "Monza" })).total, 2); assert.equal((await s.ok("find_businesses", { reach_by: "none" })).total, 1); assert.equal((await s.ok("find_businesses", { limit: 1, offset: 1 })).businesses.length, 1);
  const ask = await s.ok("delete_business", { business_id: s.ids[1] }); await s.no("delete_business", { business_id: s.ids[2], confirm: ask.confirm }); await s.ok("delete_business", { business_id: s.ids[1], confirm: ask.confirm }); await s.no("read_business", { business_id: s.ids[1] });
});

test("do not contact holds in every campaign, and one that asked to stop can't be taken off", async () => {
  const s = boot(), [a, b, c] = s.ids, two = core.createCampaign(s.db, s.uid, { name: "Altri" }); core.addProspects(s.db, s.uid, two, [{ name: "Studio Uno bis", emails: ["info@s0.example"], source: "csv" }]); const twin = s.db.prepare("SELECT id FROM prospects WHERE campaign_id = ?").get(two).id, d = await s.draft(a);
  await s.ok("do_not_contact", { business_ids: [a] }); assert.equal(s.status(d), "discarded"); assert.equal(core.getProspect(s.db, s.uid, twin).dnc, true, "the same business in another campaign too"); assert.equal(core.getProspect(s.db, s.uid, b).dnc, false);
  assert.equal((await s.ok("find_businesses", { do_not_contact: true })).total, 2); assert.deepEqual((await s.ok("set_status", { business_ids: [a, b], status: "Lost" })).left_alone_do_not_contact, ["Studio Uno"]);
  const ask = await s.ok("allow_contact_again", { business_id: a }); assert.equal(ask.done, false); await s.ok("allow_contact_again", { business_id: a, confirm: ask.confirm }); const p = core.getProspect(s.db, s.uid, a); assert.equal(p.dnc, false); assert.equal(core.suppressedBy(s.db, s.uid, p), "", "nothing left that would put it back");
  processIncoming(s.db, s.uid, { prospectId: c, extId: "1", text: "Non scrivetemi più, cancellami" }); await s.no("allow_contact_again", { business_id: c }, /can't be undone from chat/); await s.no("allow_contact_again", { business_id: b }, /not on/);
  await s.ok("update_business", { business_id: b, emails: ["info@s2.example"] }); assert.equal(core.getProspect(s.db, s.uid, b).dnc, true, "a new address that is on the list counts");
});

test("replies, digest, settings, scraper and export; secrets are never shown", async () => {
  const seen = [], s = boot({ mail: async (d, u, o) => (seen.push(o), { configured: true, scanned: 5, replies: 1, excluded: 0, attention: 0 }), instagram: async () => ({ configured: false }), scraper: { ready: async () => ({ ok: false, reason: "Docker is not installed." }), latest: () => null, cancel: () => false, start: async (u, c, o) => ({ status: "running", campaignId: c, queries: o.kinds.length * o.places.length, startedAt: "now", log: [] }) } });
  const r = await s.ok("check_replies", { days: 7 }); assert.deepEqual(seen, [{ days: 7 }]); assert.equal(r.email.replies, 1); assert.equal(r.instagram, "not connected"); await s.no("check_replies", { days: 100 });
  assert.equal((await s.ok("record_reply", { business_id: s.ids[0], text: "Quanto tempo serve?", came_by: "instagram" })).status, "Replied"); assert.equal((await s.ok("record_reply", { business_id: s.ids[1], text: "Non scrivetemi più" })).result, "excluded"); assert.equal((await s.ok("read_digest")).replies, 1);
  s.db.prepare("INSERT INTO mail_accounts (user_id, provider, mail_user, pass_enc, host, port) VALUES (?, 'gmail', 'me@example.com', 'SECRET', 'h', 993)").run(s.uid); s.db.prepare("INSERT INTO settings (user_id, k, v) VALUES (?, 'digest_webhook', 'https://ntfy.sh/hidden')").run(s.uid);
  const set = await s.ok("update_digest", { digest_hour: 7 }); assert.deepEqual(set, { daily_digest: true, digest_hour: 7 }); await s.no("update_digest", {}); await s.no("update_digest", { digest_hour: 24 }); const read = await s.ok("read_settings"); assert.equal(read.email.connected, true); assert.ok(!/SECRET|hidden/.test(JSON.stringify(read)));
  assert.equal((await s.ok("maps_scraper", { action: "status" })).docker_ready, false); await s.no("maps_scraper", { action: "start" }); await s.no("maps_scraper", { action: "cancel" }); assert.equal((await s.ok("maps_scraper", { action: "start", campaign_id: s.camp, kinds: ["bar", "pub"], places: ["Como"] })).queries, 2);
  const one = await s.ok("export_data"), two = await s.ok("export_data"); assert.notEqual(one.file, two.file); assert.equal(one.businesses, 3); assert.ok(!/SECRET|hidden|pass_hash/.test(fs.readFileSync(one.file, "utf8")));
});

test("one person cannot reach another's campaigns, businesses or drafts", async () => {
  const s = boot(), d = await s.draft(s.ids[0]), theirs = tools(s.db, () => s.other), run = (n, a) => (async () => theirs.find(t => t.name === n).run(a))();
  for (const [n, a] of [["read_campaign", { campaign_id: s.camp }], ["update_campaign", { campaign_id: s.camp, name: "x" }], ["delete_campaign", { campaign_id: s.camp }], ["update_business", { business_id: s.ids[0], city: "x" }], ["delete_business", { business_id: s.ids[0] }], ["do_not_contact", { business_ids: [s.ids[0]] }], ["approve_drafts", { draft_ids: [d] }], ["discard_drafts", { draft_ids: [d] }], ["record_reply", { business_id: s.ids[0], text: "x" }], ["add_businesses", { campaign_id: s.camp, businesses: [{ name: "x" }] }]]) await assert.rejects(run(n, a), /There is no/, n);
});
