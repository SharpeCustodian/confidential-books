// The zone operator's (dev key's) account needs a zone balance to send zone transactions: deposit 1 test dollar.
import { privateKeyToAccount } from 'viem/accounts'
import { Actions, createClient, http } from 'viem/tempo'
import { tempoLocalnet } from 'viem/chains'
import { zone, PATH_USD, PORTAL, ZONE_ID } from './scenario.mjs'
const dev = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80') // Anvil's well-known dev key; local only
const l1 = createClient({ account: dev, chain: tempoLocalnet, transport: http('http://127.0.0.1:8545') })
const z = await zone(dev)
const bal = async () => (await Actions.token.getBalance(z, { token: PATH_USD, account: dev.address })).amount
if ((await bal()) === 0n) {
  await Actions.zone.encryptedDepositSync(l1, { token: PATH_USD, amount: 1_000_000n, zoneId: ZONE_ID, portalAddress: PORTAL })
  for (let i = 0; (await bal()) === 0n; i++) { if (i > 240) throw new Error('deposit never arrived'); await new Promise((r) => setTimeout(r, 1000)) }
}
console.log('operator zone balance', await bal())
