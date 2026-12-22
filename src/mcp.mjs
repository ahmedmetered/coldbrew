// Coldbrew's connector for AI apps on this computer (Model Context Protocol). The AI app starts it; Coldbrew itself need not be open.
// Settings > Connect your AI app gives the exact line to paste. By hand: node src/mcp.mjs [--account email] [--db file]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.mjs";
import { httpErr } from "./auth.mjs";
import { pickAccount, serve } from "./mcp-stdio.mjs";
import { INSTRUCTIONS, tools } from "./connector.mjs";
import { trustRootsOnly } from "./certs.mjs";

trustRootsOnly();
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const file = arg("--db") && path.resolve(arg("--db"));
process.chdir(path.join(path.dirname(fileURLToPath(import.meta.url)), "..")); // the AI app starts us from its own folder
const db = openDb(file || process.env.DB_FILE);
const whose = () => {
  const u = pickAccount(db, arg("--account")); if (u) return u.id;
  throw httpErr(400, arg("--account") ? "That account is not in Coldbrew on this computer. Copy the line again from Coldbrew, Settings." : db.prepare("SELECT 1 FROM users").get() ? "Coldbrew has more than one account here. Copy the line again from Coldbrew, Settings: it says which account to use." : "There is no Coldbrew account on this computer yet. Ask them to open Coldbrew and create one.");
};
serve({ info: { name: "coldbrew", title: "Coldbrew", version: "0.1.0" }, instructions: INSTRUCTIONS, tools: tools(db, whose) });
