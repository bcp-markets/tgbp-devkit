#!/usr/bin/env node
/**
 * tgbp-receipts: verifies a receipt ledger offline and re-runs every decision in it.
 *
 *   tgbp-receipts verify <receipt ledger> <public key PEM>
 *
 * It reads only the two files. Exits 1 when a line fails, naming the line.
 */
import { readFile } from 'node:fs/promises'

import { verifyLedger } from './receipts.js'

const USAGE = 'Usage: tgbp-receipts verify <receipt ledger> <public key PEM>'

async function main(): Promise<void> {
  const [command, ledgerPath, keyPath, ...rest] = process.argv.slice(2)
  if (command === '--help' || command === '-h') {
    console.log(USAGE)
    return
  }
  if (command !== 'verify' || !ledgerPath || !keyPath || rest.length > 0) throw new Error(USAGE)
  const result = await verifyLedger(ledgerPath, await readFile(keyPath, 'utf8'))
  if (!result.ok) {
    console.error(`${ledgerPath}:${result.line} fails: ${result.problem}`)
    process.exitCode = 1
    return
  }
  console.log(
    `${ledgerPath} verifies: ${result.records} records, ${result.rerun} decisions re-run and matched, ${result.notRerun} not re-run.`,
  )
  console.log(`head: ${result.head ?? 'none, the ledger is empty'}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
