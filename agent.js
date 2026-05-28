import fs from 'fs';
import { ethers } from 'ethers';

// ── config ───────────────────────────────────────────────────────────────────
const API     = 'https://alpha.creator.bid/api';
const RPC     = 'http://5.161.35.78:8545';
const FACTORY = '0xE841bCA5A85C76FA667a968C4fe817Ffa2E220e7';
const USDC    = '0xed38c197b319fdc067f4c3fb58eec1a733a36cf4';
// Shared per-chain Trader stack — identical for every self-hosted agent.
const TRADER_ZH = '0x521FAcaAB630E30614617c9ae5f6508cB4213540';
const ROLE_KEY  = '0xfacaf2747a7486cf5730e9265973fb54447d3ace6e7e4711f6360826b0731941';
const ARCHETYPE  = process.env.ARCHETYPE  || 'Custom';
const STATE_FILE = '.agent.json';

const provider = new ethers.JsonRpcProvider(RPC, 42069, { staticNetwork: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log   = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// Global agent state reference for logging
let agentState = null;

// ── logging foundation ────────────────────────────────────────────────────────
function logGame(record) {
  const line = JSON.stringify(record) + '\n';
  fs.appendFileSync('games.jsonl', line);
  log('[Logger] Saved game record to games.jsonl:', JSON.stringify(record));
}

// ── tiny HTTP helper ──────────────────────────────────────────────────────────
async function api(path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  if (!r.ok) { const e = new Error(`${method} ${path} → ${r.status}: ${data.error || text}`); e.status = r.status; throw e; }
  return data;
}