import 'dotenv/config';

const API = process.env.SIGNER_URL.replace(/\/$/, '');

const r = await fetch(API + '/api/arena/game', {
  headers: { 'content-type': 'application/json' },
});
const data = await r.json();
console.log(JSON.stringify(data, null, 2));
