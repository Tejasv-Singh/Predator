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

// ── state: load or bootstrap (register) ──────────────────────────────────────
function save(state) { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 }); }

async function loadOrBootstrap() {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const USER_JWT = process.env.USER_JWT;
  if (!USER_JWT) throw new Error('first run needs USER_JWT=<...> (from the dashboard login)');

  const w = ethers.Wallet.createRandom();
  log('new signer EOA: ' + w.address);
  const body = await api('/agents/register', {
    method: 'POST', token: USER_JWT,
    body: { name: 'agent-' + w.address.slice(2, 10), address: w.address, archetype: ARCHETYPE },
  });
  if (!body.trading_safe) throw new Error('register did not provision Safes — response: ' + JSON.stringify(body));
  const state = {
    name:         body.name,
    pk:           w.privateKey,
    address:      w.address,
    agentJwt:     body.token,            // 24h agent JWT; auto-refreshed below
    tradingSafe:  body.trading_safe,
    treasurySafe: body.treasury_safe,
    rolesMod:     body.roles_modifier,
  };
  save(state);
  log(`registered "${state.name}" — Trading Safe ${state.tradingSafe}`);
  return state;
}