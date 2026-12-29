const previewNote = 'Illustrative estimate — Free Core keeps your hard spend cap and kill switch unlocked forever.'

export function shiftEvidence(events) {
  const evidence = { launch: 'unknown', source: 'unknown', hookObserved: false, previous: 0, spendNano: 0, requests: 0 }
  for (const event of events) observeEvent(evidence, event)
  return evidence
}

// Replay ledger entries and process new events identically, without rescanning on each dashboard update.
export function observeEvent(evidence, { type, detail, spent }) {
  if (type === 'start') {
    const marker = / · (mock|live) · (wrap|proxy)$/.exec(detail)
    evidence.launch = marker?.[2] ?? 'unknown'
    const source = marker?.[1] ?? (detail === 'Simulation started' ? 'mock' : detail === 'Shift started' ? 'live' : 'unknown')
    // Never present a simulation carried over from a previous run as live spend.
    evidence.source = evidence.requests && evidence.source !== source ? 'unknown' : source
  }
  if (type === 'hook_check') evidence.hookObserved = true
  // Each event records cumulative USD. Only a usage event confirms a charge.
  const total = Math.round(spent * 1e9)
  if (type === 'usage' && total > evidence.previous) {
    evidence.requests++
    evidence.spendNano += total - evidence.previous
  }
  evidence.previous = total
}

export function savingsPreview({ requests, spendNano, source }) {
  const spend = spendNano / 1e9
  const estimatedUsd = requests && source !== 'unknown' ? Math.round(spendNano * 0.15) / 1e9 : null
  const usd = n => n < 0.000001 ? '<$0.000001' : '$' + n.toFixed(n < 0.01 ? 6 : 2)
  const basis = source === 'mock' ? 'simulated' : 'settled'
  const message = estimatedUsd === null
    ? 'No estimate yet. We need confirmed spend from either live or simulated requests to model auto-routing and opt-in local cache savings.'
    : `${requests} ${basis} request${requests === 1 ? '' : 's'} · ${usd(spend)}. If auto-routing saved 10% and the opt-in local cache saved a separate 5% of that spend, you could save ${usd(estimatedUsd)}. Actual savings may be zero.`
  return { source, requests, spend, estimatedUsd, message, note: previewNote }
}
