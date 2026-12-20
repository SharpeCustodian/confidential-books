// One business month on the LOCAL Tempo chain and zone (bash local.sh), never a public network.
//
//     node scenario.mjs
//
// Funds the company and a customer on Tempo, deposits 100,000 and 5,000 into the zone (deposits are encrypted: Tempo
// sees an amount go in, not who it is for), then inside the zone the company pays three contractors and the customer
// pays the company, the company withdraws 5,000 to its own public Tempo account, and pays once more.
// Keys come from keys/<name>.json (test only), never printed.
import fs from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'
import { Actions, createClient, http, Store, Zone } from 'viem/tempo'
import { tempoLocalnet } from 'viem/chains'
import { stringToHex } from 'viem'

export const PATH_USD = '0x20C0000000000000000000000000000000000000'
export const PORTAL = '0x5ad0000000000000000000000000000000000001'
export const ZONE_ID = 1
export const zoneChain = Zone.from({ id: 5742371274753, name: 'Local zone', sourceId: 1337, rpcUrls: { default: { http: ['http://127.0.0.1:8544'] } } })
export const acct = (n) => privateKeyToAccount(JSON.parse(fs.readFileSync(new URL(`keys/${n}.json`, import.meta.url))).privateKey)
const l1 = (a) => createClient({ account: a, chain: tempoLocalnet, transport: http('http://127.0.0.1:8545') })
/** A client on the zone's redacted RPC, signed in as `a` with its own token (one store per account: viem's default
 *  store holds one token per zone, shared by every client). */
export async function zone(a) {
  const store = Store.memory()
  const z = createClient({ account: a, chain: zoneChain, transport: http('http://127.0.0.1:8544', { store }) })
  await Actions.zone.signAuthorizationToken(z, { zoneId: ZONE_ID, store })
  return z
}
const units = (s) => { const [w, f = ''] = s.split('.'); return BigInt(w) * 1_000_000n + BigInt((f + '000000').slice(0, 6)) }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const balance = async (c, who) => (await Actions.token.getBalance(c, { token: PATH_USD, account: who })).amount

async function main() {
  const who = Object.fromEntries(['company', 'alice', 'bob', 'carol', 'customer'].map((n) => [n, acct(n)]))
  const z = {}
  for (const n of Object.keys(who)) z[n] = await zone(who[n])

  // Fund on Tempo (the local faucet pays a block later), then deposit into the zone.
  for (const n of ['company', 'customer']) {
    if ((await balance(l1(who[n]), who[n].address)) === 0n) await Actions.faucet.fund(l1(who[n]), { account: who[n].address })
    while ((await balance(l1(who[n]), who[n].address)) === 0n) await wait(500)
  }
  const deposits = { company: '100000', customer: '5000' }
  for (const [n, amt] of Object.entries(deposits)) {
    const before = await balance(z[n], who[n].address)
    await Actions.zone.encryptedDepositSync(l1(who[n]), { token: PATH_USD, amount: units(amt), zoneId: ZONE_ID, portalAddress: PORTAL })
    // The zone takes in Tempo blocks once they settle, about a minute behind.
    for (let i = 0; (await balance(z[n], who[n].address)) === before; i++) {
      if (i > 240) throw new Error(`deposit for ${n} never arrived in the zone`)
      await wait(1000)
    }
    console.log(`deposit: ${n} ${amt} arrived in the zone`)
  }

  async function pay(from, to, amount, memo) {
    for (let i = 0; ; i++) {
      try {
        const r = await Actions.token.transferSync(z[from], { token: PATH_USD, to: who[to].address, amount: units(amount), ...(memo ? { memo: stringToHex(memo, { size: 32 }) } : {}) })
        console.log(`${from} -> ${to} ${amount} (${r.receipt.transactionHash.slice(0, 10)})`)
        break
      } catch (e) {
        // Until the zone has settled the Tempo block that turned transfers on, a payment is refused; wait for it.
        if (i > 120 || !/ransfer/.test(e.shortMessage ?? e.message)) throw e
        await wait(1000)
      }
    }
  }
  await pay('company', 'alice', '2500.00')
  await pay('company', 'bob', '3100.50')
  await pay('company', 'carol', '1875.25')
  await pay('customer', 'company', '1234.56', 'INV-1041')
  await pay('company', 'alice', '400.00')
  // The company takes 5,000 out of the zone to its own public Tempo account. (viem's ...Sync helper looks for a
  // system event the redacted RPC hides from accounts, so wait on the balance instead.)
  const before = await balance(z.company, who.company.address)
  const l1Before = await balance(l1(who.company), who.company.address)
  await Actions.zone.requestWithdrawal(z.company, { token: PATH_USD, amount: units('5000') })
  for (let i = 0; (await balance(z.company, who.company.address)) === before; i++) { if (i > 60) throw new Error('withdrawal not taken'); await wait(1000) }
  for (let i = 0; (await balance(l1(who.company), who.company.address)) === l1Before; i++) {
    if (i > 600) throw new Error('withdrawal never arrived on Tempo')
    await wait(1000)
  }
  console.log('withdrawal: company 5000 from the zone to its public Tempo account')
  await pay('company', 'bob', '99.99')
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
