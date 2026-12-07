# Agent payment showcase: pounds in, tGBP, a booked deposit

`showcase.ts` runs one agent payment flow end to end on Base Sepolia. The owner gives one
instruction: book two deposits. After that, no human is in the loop.

![An AI agent books a deposit with tGBP](flow.svg)

The run prints seven steps:

1. **Fund.** The agent gets a fresh wallet that holds no ETH. The owner tops it up to its £10
   balance cap. On testnet the test tGBP faucet stands in for the bank transfer; with the API, this
   step is a mint (`tgbp_mint`), and tGBP reaches the wallet once the pounds arrive.
2. **Guard.** The owner sets the spend rules. The agent may pay two services: the restaurant and
   the card issuer. It may pay at most £5 a payment and £10 a day, with a £5 budget for each
   service in any 24 hours. It may pay by card only at the venue. Every other site is refused.
   The owner's instruction names these, which stands in for approving the first payment to each.
3. **Pay.** The agent books a table for 2 at a restaurant that takes x402. It pays the £4 deposit
   in tGBP over HTTP, and the restaurant returns a booking reference.
4. **Refused: over the cap.** A table for 3 costs £6, over the £5 a payment cap.
5. **Refused: an unapproved site.** The same table, through a booking site the owner never
   approved, is refused even though it pays the restaurant's own address. The spend guard refuses
   both payments before anything is signed.
6. **Card fallback.** The agent books 1 ticket at a venue that takes only cards. It buys a
   single-use virtual card loaded with the exact £3 deposit, paying the card issuer over x402.
   The card is locked to that venue, to one charge and to 15 minutes. The venue charges it and
   confirms the booking.
7. **Totals.** The script reads both settlements on chain. It checks that the agent paid £7 in
   all, each deposit once, and that the spend ledger counts both deposits and neither refusal. It
   exits 1 if any check fails.

The x402.org facilitator settles both payments and pays their gas. The restaurant, the venue
and the card issuer run in the same process, on local ports.

## What is real and what is a stand-in

| Part | On this run |
|---|---|
| Wallet, tGBP, payments | Real, on Base Sepolia, with test tGBP |
| Spend guard and ledger | Real: the kit's `createSpendGuard` |
| x402 payments | Real: `createTgbpPaymentFetch`, settled by the x402.org facilitator |
| Bank top-up | Stand-in: the test tGBP faucet |
| Card issuer | Stand-in: [`card-issuer.ts`](card-issuer.ts), a sandbox card program; no card network |
| Merchants | Stand-ins: [`merchants.ts`](merchants.ts) |
| Owner's approval | Stand-in: the script approves the first payment to the two named services |

The faucet sends 10 test tGBP, so the deposits are scaled down to fit: £2 a head at the
restaurant and £3 a head at the venue.

## Run it

```sh
pnpm install
pnpm agent:showcase
```

The faucet funds the agent's wallet. When the faucet cannot send, the run prints the wallet's
address and waits up to 15 minutes for anyone to send it 10 test tGBP. Set
`BASE_SEPOLIA_RPC_URL` to use your own RPC endpoint.

The run makes three fresh keys in memory and writes none of them down: the agent's wallet, and
the addresses the restaurant and the card issuer are paid at. The test tGBP paid to those two
addresses stays there.

## How the agent picks its route

Each merchant publishes `GET /checkout?party=<n>`, which names the deposit and the ways to pay
it. [`bookDeposit`](agent.ts) pays over x402 when the merchant offers it. When the merchant
takes only cards, it buys a card for the exact deposit from the issuer's `POST /cards/<pence>`,
an x402 route, and posts the card to the merchant. Both routes go through one payment fetch, so
the spend guard checks every payment.

The agent trusts the price a checkout names, within the spend guard's caps and budgets. It pays
only on the checkout's own site: a checkout that points its payment at another site is refused.
If the merchant then declines the card, the error names the card's last four digits and the
settlement that loaded it, so the owner can reconcile the unspent card.
