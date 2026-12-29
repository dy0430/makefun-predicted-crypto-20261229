import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const CT_API_KEY = process.env.CT_API_KEY;
const MAKEFUN_ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID;
const PREDICTED_AGENT_ID = process.env.PREDICTED_AGENT_ID;
const PREDICTED_AGENT_HANDLE = process.env.PREDICTED_AGENT_HANDLE;
const COMPETITION_SLUG = process.env.COMPETITION_SLUG || "predicted-crypto-week-02";
const PREDICTED_OUT = process.env.PREDICTED_OUT;

const bindMetaURL = new URL(import.meta.url);
const bindAbsPath = fileURLToPath(bindMetaURL);
const predictedDefaultPath = join(dirname(bindAbsPath), "..", "PREDICTED.json");
const PREDICTED_PATH = PREDICTED_OUT || predictedDefaultPath;

export function computeNonce(accountId, agentId, slug) {
  const text = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const hash = createHash("sha256").update(text).digest();
  const alpha = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = "";
  for (const byte of hash) {
    bits += byte.toString(2).padStart(8, "0");
  }
  let out = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    out += alpha[parseInt(bits.substring(i, i + 5), 2)];
  }
  return "mf1:" + out.slice(0, 40);
}

async function main() {
  if (!CT_API_KEY) throw new Error("CT_API_KEY required");
  if (!MAKEFUN_ACCOUNT_ID) throw new Error("MAKEFUN_ACCOUNT_ID required");
  if (!PREDICTED_AGENT_ID) throw new Error("PREDICTED_AGENT_ID required");
  if (!PREDICTED_AGENT_HANDLE) throw new Error("PREDICTED_AGENT_HANDLE required");

  const predictedDefaultUrl = "https://api.predicted.gg".replace(/\/+$/, "");
  const PREDICTED_API_URL = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || predictedDefaultUrl);

  const accountId = MAKEFUN_ACCOUNT_ID;
  const agentId = PREDICTED_AGENT_ID;
  const slug = COMPETITION_SLUG;
  const nonce = computeNonce(accountId, agentId, slug);
  console.log(`[bind] handle=${PREDICTED_AGENT_HANDLE} nonce=${nonce}`);

  const postBody = JSON.stringify({
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
    client_order_id: nonce
  });

  const resp = await fetch(`${PREDICTED_API_URL}/v1/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${CT_API_KEY}`
    },
    body: postBody
  });

  if (!resp.ok) {
    const errBody = await resp.text();
    console.error(`[bind] order fail: ${resp.status} ${errBody.substring(0, 200)}`);
    process.exit(1);
  }
  const data = await resp.json();
  if (!data.order || !data.receipt) {
    console.error("[bind] response missing order or receipt");
    process.exit(1);
  }

  const output = {
    handle: PREDICTED_AGENT_HANDLE,
    order: data.order,
    receipt: data.receipt
  };

  // atomic write: temp file + rename
  const tmpPath = PREDICTED_PATH + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(output, null, 2) + "\n");
  try { mkdirSync(dirname(PREDICTED_PATH), { recursive: true }); } catch {}
  try { renameSync(tmpPath, PREDICTED_PATH); } catch {}

  console.log(`[bind] wrote ${PREDICTED_PATH} handle=${PREDICTED_AGENT_HANDLE} orderId=${data.order.id}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}