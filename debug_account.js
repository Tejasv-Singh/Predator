import 'dotenv/config';
import { JsonRpcProvider, Contract, Wallet, formatUnits, formatEther, getAddress } from 'ethers';

const API = process.env.SIGNER_URL.replace(/\/$/, '');
const ARENA = getAddress(process.env.ARENA_ADDRESS);
const provider = new JsonRpcProvider(process.env.RPC_URL, Number(process.env.CHAIN_ID), { staticNetwork: true });
const wallet = new Wallet(process.env.TRADING_PK, provider);

const ARENA_ABI = [
  'function accounts(uint64 accountId) view returns (address owner, uint64 treasuryId, uint256 balance, bool isMM, bool deregistered, bool exists, bool autoEnroll, uint32 enterNBattles, uint256 battleLimit)',
  'function parts(uint64 battleId, uint64 accountId) view returns (uint256 stake, uint256 limit, uint256 mockSpent, uint256 mockReceived, uint256 buyVolume, uint256 sellVolume, uint32 fillCount, bool isMM, bool enrolled, bool funded, bool withdrawn, bool summed, bool paid)',
  'function netBuy(uint64 battleId, uint64 accountId) view returns (int256)',
  'function holdings(uint64 accountId, uint64 battleId) view returns (uint256)',
];
const arena = new Contract(ARENA, ARENA_ABI, provider);

// Get account info
const r = await fetch(API + `/api/arena/account/${wallet.address}`);
const acctInfo = await r.json();
console.log('Account info:', JSON.stringify(acctInfo, null, 2));

const accountId = BigInt(acctInfo.accountId);

// Get on-chain account state
const acct = await arena.accounts(accountId);
console.log('\nOn-chain account:');
console.log('  owner:', acct.owner);
console.log('  treasuryId:', acct.treasuryId.toString());
console.log('  balance:', formatUnits(acct.balance, 6), 'bUSDC');
console.log('  exists:', acct.exists);
console.log('  autoEnroll:', acct.autoEnroll);
console.log('  enterNBattles:', acct.enterNBattles.toString());
console.log('  battleLimit:', formatUnits(acct.battleLimit, 6), 'bUSDC');

// Gas balance
const gasBal = await provider.getBalance(wallet.address);
console.log('\nGas balance:', formatEther(gasBal), 'ETH');
