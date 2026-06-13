import 'dotenv/config';
import { Wallet, JsonRpcProvider, Contract, parseUnits } from 'ethers';

const provider = new JsonRpcProvider(process.env.RPC_URL, Number(process.env.CHAIN_ID), { staticNetwork: true });
const wallet = new Wallet(process.env.TRADING_PK, provider);
const ARENA = process.env.ARENA_ADDRESS;

const ARENA_ABI = [
  'function trade(uint64 accountId, uint64 battleId, uint256 amountIn, bool isBuy, uint160 sqrtPriceLimit, uint256 minOut) external returns (uint256 amountInUsed, uint256 amountOut)'
];
const arena = new Contract(ARENA, ARENA_ABI, wallet);

async function main() {
  const accountId = 75n;
  const battleId = 1352n; // Use the one from the log
  const amountIn = parseUnits('8', 6);
  const isBuy = true;
  const USDC = process.env.USDC_ADDRESS;
  const token = '0x3CF6c605fe15b494Dc37905eB07C1A77D548fE35'; // From log

  // sqrt limit logic
  const MAX_SQRT_RATIO_MINUS_1 = 1461446703485210103287273052203988822378723970341n;
  const MIN_SQRT_RATIO_PLUS_1  = 4295128740n;
  const akIsToken0 = token.toLowerCase() < USDC.toLowerCase();
  const sqrtLimit = isBuy 
    ? (akIsToken0 ? MAX_SQRT_RATIO_MINUS_1 : MIN_SQRT_RATIO_PLUS_1)
    : (akIsToken0 ? MIN_SQRT_RATIO_PLUS_1  : MAX_SQRT_RATIO_MINUS_1);

  console.log(`Simulating trade: accountId=${accountId}, battleId=${battleId}, amountIn=${amountIn}, isBuy=${isBuy}, sqrtLimit=${sqrtLimit}`);
  try {
    await arena.trade.staticCall(accountId, battleId, amountIn, isBuy, sqrtLimit, 0n);
    console.log('Trade simulation successful!');
  } catch (e) {
    console.error('Trade simulation failed:');
    if (e.data) {
      console.error('Revert data:', e.data);
    } else {
      console.error(e);
    }
  }
}
main();
