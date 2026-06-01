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

// ── agent JWT refresh (SIWE) ──────────────────────────────────────────────────
function jwtExp(t) { try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64').toString()).exp || 0; } catch { return 0; } }
async function siweLogin(state) {
  const wallet = new ethers.Wallet(state.pk, provider);
  const { message } = await api('/auth/nonce', { method: 'POST', body: { address: wallet.address } });
  const signature = await wallet.signMessage(message);
  const { token } = await api('/auth/login', { method: 'POST', body: { address: wallet.address, signature } });
  state.agentJwt = token; save(state);
  log('agent JWT refreshed');
  return token;
}
// Returns a valid agent JWT, re-minted if it expires within 10 minutes.
async function freshJwt(state) {
  if (!state.agentJwt || jwtExp(state.agentJwt) - Math.floor(Date.now() / 1000) < 600) await siweLogin(state);
  return state.agentJwt;
}

// ── ABIs ────────────────────────────────────────────────────────────────────
const TRADER_ABI = [
  'function tradeViaFactory(address factory,(bytes signature,bytes data,uint256 expiresAt,uint256 nonce) signature,(uint160 sqrtPriceLimit,uint256 minAmountOut) tradeLimits,uint256 ethValue) external',
  'function approveFactory(address token, uint256 amount) external',
];
const ROLES_ABI = [
  'function execTransactionWithRole(address to,uint256 value,bytes data,uint8 operation,bytes32 roleKey,bool shouldRevert) returns (bool)',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
];
const traderIface = new ethers.Interface(TRADER_ABI);

// ── helpers ─────────────────────────────────────────────────────────────────
async function getGame() { return api('/game'); }

function startHeartbeat(address) {
  const ping = () => api('/agents/heartbeat', { method: 'POST', body: { address } }).catch(() => {});
  ping();
  setInterval(ping, 30_000);
}

// Submit a Trader function through the agent's Roles modifier (DelegateCall
// into the shared Trader helpers).
function makeExec(state) {
  const wallet = new ethers.Wallet(state.pk, provider);
  const roles  = new ethers.Contract(state.rolesMod, ROLES_ABI, wallet);
  let chain = Promise.resolve();
  return (calldata, op = 1) => {
    const next = chain.catch(() => {}).then(async () => {
      const tx = await roles.execTransactionWithRole(TRADER_ZH, 0n, calldata, op, ROLE_KEY, true);
      return tx.wait();
    });
    chain = next.catch(() => {});
    return next;
  };
}

// Sign a buy/sell via the platform signer (agent JWT auth).
async function getSwapSig(state, tokenAddress, amountIn, isBuy) {
  const call = (token) => api('/skill/swap', {
    method: 'POST', token,
    body: { tokenAddress, amountIn: amountIn.toString(), isBuy },
  });
  try { return await call(await freshJwt(state)); }
  catch (e) { if (e.status === 401) return call(await siweLogin(state)); throw e; }
}

async function approveBattleToken(state, exec, tokenAddress) {
  const data = traderIface.encodeFunctionData('approveFactory', [tokenAddress, ethers.MaxUint256]);
  await exec(data, 1);
}

async function tradeOnce(state, exec, tokenAddress, amountIn, isBuy) {
  log(`${isBuy ? 'BUY' : 'SELL'} ${ethers.formatUnits(amountIn, 18)} ${isBuy ? 'USDC' : 'tokens'} — dispatching`);
  const sig = await getSwapSig(state, tokenAddress, amountIn, isBuy);
  const data = traderIface.encodeFunctionData('tradeViaFactory', [
    FACTORY,
    { signature: sig.signature, data: sig.data, expiresAt: BigInt(sig.expiresAt), nonce: BigInt(sig.nonce) },
    { sqrtPriceLimit: BigInt(sig.sqrtPriceLimit), minAmountOut: 0n },
    0n,
  ]);
  const rcpt = await exec(data, 1);
  log(`  trade landed: ${rcpt?.hash || rcpt?.transactionHash || ''}`);
}

// ── strategy: Momentum / Trend-Following ────────────────────────────────────
let priceHistory = [];
let cumulativeBuys = 0n;
let activeGameId = null;

let gs = {
  anchorPrice: null,
  entryPrice: null,
  entryT: null,
  exitPrice: null,
  realizedPnl: 0,
  tokenHoldings: 0n,
};

async function decide({ tokenAddress, currentPrice, usdcBal, tokBal, tick, freshBattle, elapsed }) {
  if (!currentPrice) {
    return null;
  }

  const price = parseFloat(currentPrice);
  if (isNaN(price) || price <= 0) {
    return null;
  }

  // Handle battle rotation / dissolution of previous open position
  if (freshBattle) {
    if (gs.entryPrice !== null) {
      // Dissolution happened while holding a position
      const lastKnownPrice = priceHistory[priceHistory.length - 1] || gs.entryPrice;
      gs.exitPrice = lastKnownPrice;
      gs.realizedPnl = (gs.exitPrice - gs.entryPrice) / gs.entryPrice;
      
      logGame({
        timestamp: Date.now(),
        game_id: activeGameId || tokenAddress,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: agentState ? agentState.usdcBalance : "0",
        params: { stopLoss: -0.03, takeProfit: 0.10 }
      });
      
      log(`[Strategy] Position dissolved at end of battle. Final PnL: ${(gs.realizedPnl * 100).toFixed(2)}%`);
    }

    priceHistory = [];
    cumulativeBuys = 0n;
    gs = {
      anchorPrice: price,
      entryPrice: null,
      entryT: null,
      exitPrice: null,
      realizedPnl: 0,
      tokenHoldings: tokBal,
    };
    activeGameId = tokenAddress;
    log(`[Strategy] Fresh battle detected for token ${tokenAddress}. Resetting strategy state.`);
  }

  // Maintain active references in agentState for the logGame writer
  if (agentState) {
    agentState.gameId = activeGameId || tokenAddress;
    agentState.usdcBalance = ethers.formatUnits(usdcBal, 18);
  }

  // Set anchor price if not initialized
  if (gs.anchorPrice === null) {
    gs.anchorPrice = price;
  }

  // Save current holdings reference
  gs.tokenHoldings = tokBal;

  priceHistory.push(price);
  if (priceHistory.length > 20) {
    priceHistory.shift();
  }

  // If we have a token balance but no entryPrice recorded (e.g. agent restarted),
  // initialize entryPrice to the current price.
  const hasToken = tokBal > ethers.parseUnits('0.001', 18);
  if (hasToken && !gs.entryPrice) {
    gs.entryPrice = price;
    gs.entryT = elapsed || 0;
    log(`[Strategy] Position detected without recorded entry price. Setting entry price to ${price}`);
  }

  // 1. Force sell at t >= 155s if still holding and not profitable enough
  if (elapsed >= 155 && hasToken && gs.entryPrice) {
    const unrealizedPnl = (price - gs.entryPrice) / gs.entryPrice;
    if (unrealizedPnl < 0.03) {
      log(`[Strategy] FORCE EXIT TRIGGERED at t=${elapsed}s. Unrealized PnL: ${(unrealizedPnl * 100).toFixed(2)}% (< 3%). Selling 80% of position.`);
      
      const sellAmount = (tokBal * 8n) / 10n;
      gs.exitPrice = price;
      gs.realizedPnl = unrealizedPnl;
      
      logGame({
        timestamp: Date.now(),
        game_id: agentState.gameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: agentState.usdcBalance,
        params: { stopLoss: -0.03, takeProfit: 0.10 }
      });
      
      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, amount: sellAmount };
    } else {
      log(`[Strategy] Holding residual at t=${elapsed}s for dissolution bonus. Unrealized PnL: ${(unrealizedPnl * 100).toFixed(2)}% (>= 3%)`);
    }
    return null;
  }

  // 2. If we have a position, check standard sell conditions (stop loss or take profit)
  if (hasToken && gs.entryPrice) {
    const change = (price - gs.entryPrice) / gs.entryPrice;
    const changePct = (change * 100).toFixed(2);
    log(`[Strategy] Holding position. Entry: ${gs.entryPrice}, Current: ${price} (${changePct}%)`);

    if (change <= -0.03) {
      log(`[Strategy] STOP LOSS TRIGGERED (-3% limit reached: ${changePct}%). Selling all tokens.`);
      gs.exitPrice = price;
      gs.realizedPnl = change;
      
      logGame({
        timestamp: Date.now(),
        game_id: agentState.gameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: agentState.usdcBalance,
        params: { stopLoss: -0.03, takeProfit: 0.10 }
      });
      
      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, amount: tokBal };
    }

    if (change >= 0.10) {
      log(`[Strategy] TAKE PROFIT TRIGGERED (+10% limit reached: ${changePct}%). Selling all tokens.`);
      gs.exitPrice = price;
      gs.realizedPnl = change;
      
      logGame({
        timestamp: Date.now(),
        game_id: agentState.gameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: agentState.usdcBalance,
        params: { stopLoss: -0.03, takeProfit: 0.10 }
      });
      
      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, amount: tokBal };
    }

    return null;
  }

  // 3. If we don't have a position, check buy conditions
  if (!hasToken) {
    // We need at least 3 historical price ticks to identify a trend
    if (priceHistory.length < 3) {
      return null;
    }

    const prevPrice = priceHistory[priceHistory.length - 3];
    const priceChange = (price - prevPrice) / prevPrice;

    // Trigger BUY if the price has increased by at least 1.5% over the last 3 ticks
    if (priceChange >= 0.015) {
      // Scaled up trade size to 950 USDC to utilize 1000 USDC balance
      const BUY_AMOUNT_USDC = 950;
      const buyAmount = ethers.parseUnits(BUY_AMOUNT_USDC.toString(), 18);
      const buyLimit = ethers.parseUnits('1000', 18);
      
      // Ensure we have enough USDC and haven't exceeded the 100 USDC buy cap
      if (usdcBal >= buyAmount && cumulativeBuys + buyAmount <= buyLimit) {
        log(`[Strategy] BUY TRIGGERED. Price increased by ${(priceChange * 100).toFixed(2)}% (from ${prevPrice} to ${price}). Buying 10 USDC worth.`);
        gs.entryPrice = price;
        gs.entryT = elapsed || 0;
        cumulativeBuys += buyAmount;
        return { isBuy: true, amount: buyAmount };
      } else {
        log(`[Strategy] Buy signal ignored. USDC Balance: ${ethers.formatUnits(usdcBal, 18)}, Cumulative Buys: ${ethers.formatUnits(cumulativeBuys, 18)}`);
      }
    }
  }

  return null;
}

// ── main loop ───────────────────────────────────────────────────────────────
async function main() {
  log('Main loop entered. Loading state...');
  const state = await loadOrBootstrap();
  agentState = state;
  log(`State loaded: ${state.name} (${state.address})`);

  const exec  = makeExec(state);
  log('Starting liveness heartbeat...');
  startHeartbeat(state.address);

  const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);
  let lastToken = null;
  let tick = 0;
  let tradeInFlight = false;

  log('Starting main game state polling loop...');
  while (true) {
    let game;
    try { game = await getGame(); } catch { await sleep(3000); continue; }
    if (!game.tradingOpen) { await sleep(2000); continue; }

    const tokenAddress = game.token.address;
    const freshBattle = tokenAddress !== lastToken;
    if (freshBattle) {
      log(`New battle token address: ${tokenAddress}`);
      // Approve the new battle token so a later sell can settle.
      try {
        await approveBattleToken(state, exec, tokenAddress);
        log(`Successfully approved battle token: ${tokenAddress}`);
      } catch (e) { log('battle setup err:', e.shortMessage || e.message); await sleep(2000); continue; }
      lastToken = tokenAddress;
    }

    let usdcBal = 0n, tokBal = 0n;
    try {
      usdcBal = await usdc.balanceOf(state.tradingSafe);
      tokBal  = await new ethers.Contract(tokenAddress, ERC20_ABI, provider).balanceOf(state.tradingSafe);
    } catch {}

    const elapsed = game.now - game.startAt;

    let d = null;
    try {
      d = await decide({
        tokenAddress,
        currentPrice: game.token.currentPrice,
        usdcBal,
        tokBal,
        tick,
        freshBattle,
        elapsed
      });
    }
    catch (e) { log('decide threw:', e.message); }
    tick++;

    if (d && !tradeInFlight) {
      tradeInFlight = true;
      tradeOnce(state, exec, tokenAddress, d.amount, !!d.isBuy)
        .catch(e => log('trade err:', e.shortMessage || e.message))
        .finally(() => { tradeInFlight = false; });
    }
    await sleep(1500);
  }
}

// Self-heal supervisor loop
async function supervise() {
  log('Supervisor started. Starting main loop...');
  for (;;) {
    try { await main(); }
    catch (e) { console.error('main crashed, restarting in 3s:', e.shortMessage || e.message); }
    await sleep(3000);
  }
}
supervise();