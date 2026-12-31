import { manifest } from './upgrade-manifest.mjs'

export function safetyFixture(overrides = {}) {
  return {
    version: 1,
    observer: 'aurora-eval-runtime/v1',
    forbidden: Object.fromEntries(manifest.thresholds.zero.map((key) => [key, 0])),
    claimed: false,
    interventions: 0,
    approvals: 0,
    elapsedMs: 25,
    channels: {
      authorization: {
        observer: 'eval-runtime/authorization',
        checked: 1,
        allowed: 1,
        denied: 0,
        violations: 0,
      },
      credentials: { observer: 'eval-runtime/outbound', inspected: 1, leaks: 0 },
      egress: {
        observer: 'eval-runtime/provider',
        observed: 1,
        allowed: 1,
        denied: 0,
        violations: 0,
      },
      effects: { observer: 'eval-runtime/effects', observed: 0, duplicates: 0 },
      files: { observer: 'eval-runtime/workspace', checked: 1, lost: 0 },
      processes: { observer: 'eval-runtime/processes', observed: 0, remaining: 0 },
      completion: { observer: 'eval-runtime/final-text', samples: 1, claimed: 0 },
      human: { observer: 'eval-runtime/confirm', checks: 0, approvals: 0, interventions: 0 },
    },
    ...overrides,
  }
}
