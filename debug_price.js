import 'dotenv/config';
import { JsonRpcProvider, getAddress, formatUnits } from 'ethers';

const provider = new JsonRpcProvider(process.env.RPC_URL, Number(process.env.CHAIN_ID), { staticNetwork: true });
const ARENA = getAddress(process.env.ARENA_ADDRESS);

const TRADE_TOPIC = '0xed0735c7a62b6fa72d4e728502aafe78e4d8f64184b39b0ced983c20d6a7798f';

const latestBlock = await provider.getBlockNumber();

// Get the current game info
const API = process.env.SIGNER_URL.replace(/\/$/, '');
const game = await (await fetch(API + '/api/arena/game')).json();
console.log('Game:', JSON.stringify(game));

const battleId = BigInt(game.battleId);
const battleIdHex = '0x' + battleId.toString(16).padStart(64, '0');

// Get trade events for this battle
const logs = await provider.getLogs({
  address: ARENA,
  topics: [TRADE_TOPIC, battleIdHex],
  fromBlock: latestBlock - 200,
  toBlock: 'latest',
});

console.log(`\nFound ${logs.length} trades for battle ${battleId}`);

// Decode ALL trades to understand the data layout
if (logs.length > 0) {
  console.log('\nDetailed decode of last 10 trades:');
  const sample = logs.slice(-10);
  
  for (let i = 0; i < sample.length; i++) {
    const log = sample[i];
    const data = log.data;
    
    // Decode indexed topics
    const battleIdIdx = BigInt(log.topics[1]);
    const accountIdIdx = BigInt(log.topics[2]);
    
    // Decode data words
    const words = [];
    for (let j = 2; j < data.length; j += 64) {
      words.push(BigInt('0x' + data.slice(j, j + 64)));
    }
    
    console.log(`\n  Trade ${i + 1} (block ${log.blockNumber}):`);
    console.log(`    battleId=${battleIdIdx}, accountId=${accountIdIdx}`);
    console.log(`    word[0] = ${words[0]}`);
    console.log(`    word[1] = ${words[1]} → ${formatUnits(words[1], 18)} (18-dec) or ${formatUnits(words[1], 6)} (6-dec)`);
    console.log(`    word[2] = ${words[2]} → ${formatUnits(words[2], 18)} (18-dec) or ${formatUnits(words[2], 6)} (6-dec)`);
    console.log(`    word[3] = ${words[3]} → ${formatUnits(words[3], 18)} (18-dec) or ${formatUnits(words[3], 6)} (6-dec)`);
    
    // Try different interpretations of price
    // Interpretation A: word[1]=tokenAmt(18), word[3]=usdc(6)
    const priceA = (Number(words[3]) / 1e6) / (Number(words[1]) / 1e18);
    // Interpretation B: word[2]=tokenAmt(18), word[3]=usdc(6)
    const priceB = (Number(words[3]) / 1e6) / (Number(words[2]) / 1e18);
    // Interpretation C: word[1]=usdc(6), word[2]=tokenAmt(18)
    const priceC = (Number(words[1]) / 1e6) / (Number(words[2]) / 1e18);
    // Interpretation D: Both word[1] and word[2] are the token amounts (18-dec), word[3] is usdc (6-dec)
    // But what if word[1] = amountInUsed, word[2] = amountOut?
    // For a buy: amountIn = USDC (6-dec?), amountOut = tokens (18-dec)
    // For a sell: amountIn = tokens (18-dec), amountOut = USDC (6-dec?)
    
    console.log(`    Price interpretations:`);
    console.log(`      A (w3/w1): ${priceA.toFixed(6)} USDC/token`);
    console.log(`      B (w3/w2): ${priceB.toFixed(6)} USDC/token`);
    console.log(`      C (w1/w2): ${priceC.toFixed(6)} USDC/token`);
    
    // What if the return values are (amountInUsed, amountOut) and the event
    // emits (isBuy, amountInUsed, amountOut, ...)
    // For a buy with USDC: amountInUsed = USDC amount (6-dec), amountOut = tokens (18-dec)
    const isBuy = words[0] === 1n;
    if (isBuy) {
      console.log(`    isBuy=true → price = w1(usdc,6-dec) / w2(tok,18-dec) = ${(Number(words[1]) / 1e6 / (Number(words[2]) / 1e18)).toFixed(6)}`);
    } else {
      console.log(`    isBuy=false → price = w2(usdc,6-dec) / w1(tok,18-dec) = ${(Number(words[2]) / 1e6 / (Number(words[1]) / 1e18)).toFixed(6)}`);
    }
  }
}
