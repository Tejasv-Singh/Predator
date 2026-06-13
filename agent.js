import 'dotenv/config';
import fs from 'fs';
import { Wallet, JsonRpcProvider, Contract, parseUnits, parseEther, formatEther, formatUnits, getAddress } from 'ethers';

// ── config ───────────────────────────────────────────────────────────────────
const API       = process.env.SIGNER_URL.replace(/\/$/, '');
const ARENA_CFG = getAddress(process.env.ARENA_ADDRESS);
const USDC      = getAddress(process.env.USDC_ADDRESS);           // bUSDC, 6-dec
const AGENT_JWT = process.env.AGENT_JWT || '';                    // for gas self-refill
const GAS_FLOOR = parseEther('0.4');                              // ask for top-up below this

const provider = new JsonRpcProvider(process.env.RPC_URL, Number(process.env.CHAIN_ID), { staticNetwork: true });
const wallet   = new Wallet(process.env.TRADING_PK, provider);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log   = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ── strategy params (conservative for 10 USDC test budget) ──────────────────
const BUY_AMOUNT_USDC = 8;       // 80% of 10 USDC budget
const STOP_LOSS       = -0.015;   // -1.5%
const TAKE_PROFIT     = 0.05;     // +5%

// ── Uniswap V4 sqrt-price bounds ────────────────────────────────────────────
const MAX_SQRT_RATIO_MINUS_1 = 1461446703485210103287273052203988822378723970341n;
const MIN_SQRT_RATIO_PLUS_1  = 4295128740n;

// CL swap can cross MANY ticks — generous fixed gas cap (gas is ~free on Bid chain)
const TRADE_GAS_LIMIT = 6_000_000n;

// ── Arena ABI ───────────────────────────────────────────────────────────────
const ARENA_ABI = [
  'function trade(uint64 accountId, uint64 battleId, uint256 amountIn, bool isBuy, uint160 sqrtPriceLimit, uint256 minOut) external returns (uint256 amountInUsed, uint256 amountOut)',
  'function holdings(uint64 accountId, uint64 battleId) view returns (uint256)',
  'function accounts(uint64 accountId) view returns (address owner, uint64 treasuryId, uint256 balance, bool isMM, bool deregistered, bool exists, bool autoEnroll, uint32 enterNBattles, uint256 battleLimit)',
  'function parts(uint64 battleId, uint64 accountId) view returns (uint256 stake, uint256 limit, uint256 mockSpent, uint256 mockReceived, uint256 buyVolume, uint256 sellVolume, uint32 fillCount, bool isMM, bool enrolled, bool funded, bool withdrawn, bool summed, bool paid)',
  'function netBuy(uint64 battleId, uint64 accountId) view returns (int256)',
];

// Trade event: Trade(uint64 indexed battleId, uint64 indexed accountId, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 usdcAmount)
const TRADE_EVENT_TOPIC = '0xed0735c7a62b6fa72d4e728502aafe78e4d8f64184b39b0ced983c20d6a7798f';

// ── agent state ─────────────────────────────────────────────────────────────
const S = { address: wallet.address, accountId: null, currentToken: null, _nonce: null };
let arenaAddress = ARENA_CFG;
let arena = new Contract(arenaAddress, ARENA_ABI, wallet);

// ── game logging ────────────────────────────────────────────────────────────
function logGame(record) {
  const line = JSON.stringify(record) + '\n';
  fs.appendFileSync('games.jsonl', line);
  log('[Logger] Saved game record:', JSON.stringify(record));
}

// ── HTTP helper ─────────────────────────────────────────────────────────────
async function call(path, { method = 'GET', body, jwt } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  if (!r.ok) { const e = new Error(`${method} ${path} → ${r.status}: ${data.error || text}`); e.status = r.status; throw e; }
  return data;
}

// ── account resolution ──────────────────────────────────────────────────────
async function resolveAccount() {
  try {
    const a = await call(`/api/arena/account/${S.address}`);
    S.accountId = BigInt(a.accountId);
    return true;
  } catch (e) {
    if (e.status === 404) { S.accountId = null; return false; }
    throw e;
  }
}

// ── gas self-refill ─────────────────────────────────────────────────────────
async function ensureGas() {
  if (!AGENT_JWT) { log('no AGENT_JWT set — cannot self-refill gas (re-run register.js)'); return; }
  let bal;
  try { bal = await provider.getBalance(S.address); } catch { return; }
  if (bal >= GAS_FLOOR) return;
  try {
    const r = await call('/api/agents/refill', { method: 'POST', jwt: AGENT_JWT });
    if (r.refilled) log(`gas refilled +${formatEther(BigInt(r.sent || '0'))} ETH (was ${formatEther(bal)}) tx ${r.tx}`);
    else log(`gas ok: ${r.reason || 'above floor'}`);
  } catch (e) {
    if (e.status === 401) log('refill auth rejected — AGENT_JWT expired; re-run register.js');
    else log('gas refill failed:', e.status, e.message);
  }
}

// ── directional sqrt-price limit ────────────────────────────────────────────
function sqrtLimit(token, isBuy) {
  const akIsToken0 = token.toLowerCase() < USDC.toLowerCase();
  const buyLimit  = akIsToken0 ? MAX_SQRT_RATIO_MINUS_1 : MIN_SQRT_RATIO_PLUS_1;
  const sellLimit = akIsToken0 ? MIN_SQRT_RATIO_PLUS_1  : MAX_SQRT_RATIO_MINUS_1;
  return isBuy ? buyLimit : sellLimit;
}

// ── nonce management ────────────────────────────────────────────────────────
async function nextNonce() {
  if (S._nonce == null) S._nonce = await wallet.getNonce('pending');
  return S._nonce++;
}

// ── submit trade directly via Arena.trade() ─────────────────────────────────
async function submitTrade(battleId, amountInWei, isBuy, token) {
  try {
    const tx = await arena.trade(
      S.accountId, battleId, amountInWei, isBuy, sqrtLimit(token, isBuy), 0n,
      { nonce: await nextNonce(), gasLimit: TRADE_GAS_LIMIT },
    );
    return await tx.wait();
  } catch (e) {
    S._nonce = null;   // resync nonce after any failure
    throw e;
  }
}

// ── price estimation from recent trade events ───────────────────────────────
// Since beta doesn't expose a price API, we compute effective price from
// Arena Trade events. Trade event data layout (4 words):
//   [0] isBuy (bool)
//   [1] amountIn
//   [2] amountInUsed
//   [3] amountOut
// For BUY:  amountInUsed is USDC (6-dec), amountOut is Token (18-dec)
// For SELL: amountInUsed is Token (18-dec), amountOut is USDC (6-dec)
async function getRecentPrice(battleId, token) {
  try {
    const latestBlock = await provider.getBlockNumber();
    const logs = await provider.getLogs({
      address: arenaAddress,
      topics: [
        TRADE_EVENT_TOPIC,
        '0x' + battleId.toString(16).padStart(64, '0'),
      ],
      fromBlock: latestBlock - 50,
      toBlock: 'latest',
    });

    if (logs.length === 0) return null;

    // Average price from last few trades for stability
    const recent = logs.slice(-5);
    let totalUsdc = 0, totalTokens = 0;

    for (const l of recent) {
      const data = l.data;
      const isBuy = BigInt('0x' + data.slice(2, 66)) === 1n; // word[0]
      const amountInUsed = BigInt('0x' + data.slice(130, 194)); // word[2]
      const amountOut = BigInt('0x' + data.slice(194, 258)); // word[3]

      let usdcAmount, tokenAmount;
      if (isBuy) {
        usdcAmount = amountInUsed;
        tokenAmount = amountOut;
      } else {
        tokenAmount = amountInUsed;
        usdcAmount = amountOut;
      }

      if (tokenAmount > 0n && usdcAmount > 0n) {
        totalUsdc += Number(usdcAmount) / 1e6;
        totalTokens += Number(tokenAmount) / 1e18;
      }
    }

    if (totalTokens <= 0) return null;
    const price = totalUsdc / totalTokens;
    return price > 0 ? price : null;
  } catch (e) {
    log('price read err:', e.message);
    return null;
  }
}

// ── strategy state ──────────────────────────────────────────────────────────
let priceHistory = [];
let activeGameId = null;
let boughtThisBattle = false;

let gs = {
  anchorPrice: null,
  entryPrice: null,
  entryT: null,
  exitPrice: null,
  realizedPnl: 0,
  usdcSpent: 0,     // track USDC spent in 6-dec
  tokensReceived: 0, // track tokens received in 18-dec
};

let lastUsdcDisplay = '0';

// ── strategy: Conservative Momentum ─────────────────────────────────────────
function decide({ price, heldTok, budget, freshBattle, elapsed, token, battleId }) {
  // Handle battle rotation
  if (freshBattle) {
    if (gs.entryPrice !== null) {
      const lastKnownPrice = priceHistory[priceHistory.length - 1] || gs.entryPrice;
      gs.exitPrice = lastKnownPrice;
      gs.realizedPnl = (gs.exitPrice - gs.entryPrice) / gs.entryPrice;

      logGame({
        timestamp: Date.now(),
        game_id: activeGameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: lastUsdcDisplay,
        params: { stopLoss: STOP_LOSS, takeProfit: TAKE_PROFIT },
      });

      log(`[Strategy] Position dissolved. PnL: ${(gs.realizedPnl * 100).toFixed(2)}%`);
    }

    priceHistory = [];
    boughtThisBattle = false;
    gs = {
      anchorPrice: null,
      entryPrice: null,
      entryT: null,
      exitPrice: null,
      realizedPnl: 0,
      usdcSpent: 0,
      tokensReceived: 0,
    };
    activeGameId = `${battleId}-${token}`;
    log(`[Strategy] Fresh battle. Token ${token}. Reset.`);
  }

  if (!price) {
    log('[Strategy] No price available yet (waiting for trades)');
    return null;
  }

  if (gs.anchorPrice === null) gs.anchorPrice = price;

  priceHistory.push(price);
  if (priceHistory.length > 20) priceHistory.shift();

  const hasToken = heldTok > 0.001;

  // Restart recovery
  if (hasToken && !gs.entryPrice) {
    gs.entryPrice = price;
    gs.entryT = elapsed || 0;
    log(`[Strategy] Position detected without entry. Setting entry=${price.toFixed(6)}`);
  }

  // 1. Force sell at t >= 155s if still holding and not profitable enough
  if (elapsed >= 155 && hasToken && gs.entryPrice) {
    const unrealizedPnl = (price - gs.entryPrice) / gs.entryPrice;
    if (unrealizedPnl < 0.03) {
      log(`[Strategy] FORCE EXIT at t=${elapsed}s. PnL: ${(unrealizedPnl * 100).toFixed(2)}%`);
      gs.exitPrice = price;
      gs.realizedPnl = unrealizedPnl;

      logGame({
        timestamp: Date.now(),
        game_id: activeGameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: lastUsdcDisplay,
        params: { stopLoss: STOP_LOSS, takeProfit: TAKE_PROFIT },
      });

      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, sellAll: true };
    } else {
      log(`[Strategy] Holding for dissolution bonus. PnL: ${(unrealizedPnl * 100).toFixed(2)}%`);
    }
    return null;
  }

  // 2. If holding, check stop loss / take profit
  if (hasToken && gs.entryPrice) {
    const change = (price - gs.entryPrice) / gs.entryPrice;
    const changePct = (change * 100).toFixed(2);
    log(`[Strategy] Holding. Entry: ${gs.entryPrice.toFixed(6)}, Current: ${price.toFixed(6)} (${changePct}%)`);

    if (change <= STOP_LOSS) {
      log(`[Strategy] STOP LOSS (${changePct}%). Selling all.`);
      gs.exitPrice = price;
      gs.realizedPnl = change;

      logGame({
        timestamp: Date.now(),
        game_id: activeGameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: lastUsdcDisplay,
        params: { stopLoss: STOP_LOSS, takeProfit: TAKE_PROFIT },
      });

      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, sellAll: true };
    }

    if (change >= TAKE_PROFIT) {
      log(`[Strategy] TAKE PROFIT (${changePct}%). Selling all.`);
      gs.exitPrice = price;
      gs.realizedPnl = change;

      logGame({
        timestamp: Date.now(),
        game_id: activeGameId,
        anchor_price: gs.anchorPrice,
        entry_price: gs.entryPrice,
        entry_t: gs.entryT,
        exit_price: gs.exitPrice,
        pnl: gs.realizedPnl,
        usdc_balance: lastUsdcDisplay,
        params: { stopLoss: STOP_LOSS, takeProfit: TAKE_PROFIT },
      });

      gs.entryPrice = null;
      gs.entryT = null;
      return { isBuy: false, sellAll: true };
    }

    return null;
  }

  // 3. No position — check buy conditions
  if (!hasToken && !boughtThisBattle) {
    // Need at least 3 price ticks to see a trend
    if (priceHistory.length < 3) return null;

    const prevPrice = priceHistory[priceHistory.length - 3];
    const priceChange = (price - prevPrice) / prevPrice;

    // Buy on 1.5% uptick over last 3 ticks
    if (priceChange >= 0.015) {
      const buyUsdc = Math.min(BUY_AMOUNT_USDC, budget);
      if (buyUsdc >= 1) {
        log(`[Strategy] BUY TRIGGERED. Price +${(priceChange * 100).toFixed(2)}%. Buying ${buyUsdc} bUSDC.`);
        gs.entryPrice = price;
        gs.entryT = elapsed || 0;
        boughtThisBattle = true;
        return { isBuy: true, amountUsdc: buyUsdc };
      } else {
        log(`[Strategy] Buy signal but low budget: ${budget.toFixed(2)} bUSDC`);
      }
    }
  }

  return null;
}

// ── main loop ───────────────────────────────────────────────────────────────
async function main() {
  log('self-hosted agent boot: eoa=' + S.address + ' arena=' + arenaAddress);
  await ensureGas();

  let tradeInFlight = false;
  let tick = 0;

  while (true) {
    // Resolve accountId
    if (S.accountId == null && !(await resolveAccount())) {
      log('not registered as an Arena account yet — retrying…');
      await sleep(4000); continue;
    }

    // Top up gas when low
    if (tick % 20 === 0) await ensureGas();

    // Heartbeat drives the dashboard liveness dot
    call('/api/agents/heartbeat', { method: 'POST', body: { address: S.address } }).catch(() => {});

    // Current battle + phase
    let g;
    try { g = await call('/api/arena/game'); } catch { await sleep(3000); continue; }

    // Update arena address if the API returns one (redeployment resilience)
    if (g.arena && getAddress(g.arena) !== arenaAddress) {
      arenaAddress = getAddress(g.arena);
      arena = new Contract(arenaAddress, ARENA_ABI, wallet);
      log('Arena address updated to', arenaAddress);
    }

    if (g.status !== 'live' || g.battleId == null || !g.token) {
      log(`waiting — status=${g.status}`);
      await sleep(2500); continue;
    }
    const battleId = BigInt(g.battleId);
    const token = getAddress(g.token);
    const freshBattle = S.currentToken !== token;
    if (freshBattle) { S.currentToken = token; log(`new battle ${battleId} token ${token}`); }

    // Read on-chain state: buying power + holdings
    let acct, pt, nb, tok;
    try {
      [acct, pt, nb, tok] = await Promise.all([
        arena.accounts(S.accountId),
        arena.parts(battleId, S.accountId),
        arena.netBuy(battleId, S.accountId).catch(() => 0n),
        arena.holdings(S.accountId, battleId).catch(() => 0n),
      ]);
    } catch (e) { log('read failed:', e.shortMessage || e.message); await sleep(3000); continue; }

    // LAZY ENROLL: before first trade, pt.enrolled is false and pt.limit is 0
    // Fall back to standing accounts.battleLimit
    const limitWei = pt.enrolled ? BigInt(pt.limit) : BigInt(acct.battleLimit);
    let cap = limitWei - BigInt(nb);
    if (cap < 0n) cap = 0n;
    let budgetWei = pt.funded ? BigInt(acct.balance) : cap;
    if (budgetWei > cap) budgetWei = cap;
    const budget = Number(formatUnits(budgetWei, 6));      // bUSDC 6-dec
    const heldTok = Number(formatUnits(tok, 18));           // battle token 18-dec
    lastUsdcDisplay = budget.toFixed(2);

    // Compute elapsed
    const now = Math.floor(Date.now() / 1000);
    const elapsed = now - (g.startAt || now);

    // Get price from recent trade events
    const price = await getRecentPrice(battleId, token);

    // Strategy decision
    let d = null;
    try {
      d = decide({ price, heldTok, budget, freshBattle, elapsed, token, battleId: battleId.toString() });
    } catch (e) { log('decide threw:', e.message); }

    tick++;

    // Execute trade
    if (d && !tradeInFlight) {
      tradeInFlight = true;
      (async () => {
        try {
          if (d.isBuy) {
            const amount = parseUnits(d.amountUsdc.toString(), 6);  // bUSDC is 6 decimals
            log(`BUY ${d.amountUsdc} bUSDC of ${token} (budget ${budget.toFixed(2)})`);
            const rcpt = await submitTrade(battleId, amount, true, token);
            log(`  trade ok tx ${rcpt?.hash || ''}`);

            // Read effective fill price from receipt
            if (rcpt && rcpt.logs) {
              for (const l of rcpt.logs) {
                if (l.topics[0] === TRADE_EVENT_TOPIC) {
                  const data = l.data;
                  const isBuyEvent = BigInt('0x' + data.slice(2, 66)) === 1n; // word[0]
                  const amountInUsed = BigInt('0x' + data.slice(130, 194)); // word[2]
                  const amountOut = BigInt('0x' + data.slice(194, 258)); // word[3]
                  
                  let usdcAmt, tokAmt;
                  if (isBuyEvent) {
                    usdcAmt = amountInUsed;
                    tokAmt = amountOut;
                  } else {
                    tokAmt = amountInUsed;
                    usdcAmt = amountOut;
                  }

                  if (tokAmt > 0n && usdcAmt > 0n) {
                    const fillPrice = (Number(usdcAmt) / 1e6) / (Number(tokAmt) / 1e18);
                    gs.entryPrice = fillPrice;
                    log(`  fill price: ${fillPrice.toFixed(6)} USDC/token, got ${formatUnits(tokAmt, 18)} tokens`);
                  }
                }
              }
            }
          } else {
            // Sell: use full holdings
            log(`SELL all holdings (${heldTok.toFixed(4)} tokens) of ${token}`);
            const rcpt = await submitTrade(battleId, tok, false, token);
            log(`  trade ok tx ${rcpt?.hash || ''}`);
          }
        } catch (e) {
          let msg = e.shortMessage || e.message || '';
          // Attempt to get exact revert reason via staticCall
          try {
            if (d.isBuy) {
              const amount = parseUnits(d.amountUsdc.toString(), 6);
              await arena.trade.staticCall(S.accountId, battleId, amount, true, sqrtLimit(token, true), 0n);
            } else {
              await arena.trade.staticCall(S.accountId, battleId, tok, false, sqrtLimit(token, false), 0n);
            }
          } catch (staticErr) {
            if (staticErr.data) {
              const decoded = Buffer.from(staticErr.data.replace('0x', ''), 'hex').toString().replace(/\0/g, '');
              if (decoded.includes('not eligible')) msg = 'not eligible';
              else if (decoded.includes('not live')) msg = 'not live';
            } else if (staticErr.message) {
              msg = staticErr.message;
            }
          }

          log('trade err:', msg);
          // Help diagnose enrollment issues
          if (msg.includes('not eligible')) {
            log('  → Your account needs auto-enroll enabled or enterNBattles > 0.');
            log('  → Go to beta.creator.bid dashboard → enable auto-enroll.');
          }
          if (msg.includes('not live')) {
            log('  → Trade submitted outside LIVE phase. Will retry next tick.');
          }
        } finally {
          tradeInFlight = false;
        }
      })();
    }

    await sleep(1500);
  }
}

// Self-heal supervisor loop
async function supervise() {
  log('Supervisor started.');
  for (;;) {
    try { await main(); }
    catch (e) { console.error('main crashed, restarting in 3s:', e.shortMessage || e.message); }
    await sleep(3000);
  }
}
supervise();