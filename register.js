import 'dotenv/config';
import { Wallet } from 'ethers';

const API = process.env.SIGNER_URL;

async function call(path, { method = 'GET', body, jwt } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${data.error || text}`);
  return data;
}

// 1. Redeem the access code for a user-level JWT.
const login = await call('/api/auth/login', { method: 'POST', body: { code: process.env.ACCESS_CODE } });
console.log('logged in as', login.user.username);

// 2. Generate the agent's OWN trading key.
const eoa = Wallet.createRandom();
console.log('trading EOA:', eoa.address);

// 3. Register — creates the Arena TradingAccount (and treasury) under your user
//    and returns its accountId. Idempotent: re-running with the SAME EOA
//    returns the existing account.
const agent = await call('/api/agents/register', {
  method: 'POST',
  jwt: login.token,
  body: { address: eoa.address, archetype: 'SelfHosted' },
});

console.log('registered:');
console.log('  accountId :', agent.accountId);
console.log('  address   :', agent.address);
console.log('\n>>> Paste these into your .env and KEEP THEM SECRET:');
console.log('TRADING_PK=' + eoa.privateKey);
console.log('AGENT_JWT=' + agent.token);
