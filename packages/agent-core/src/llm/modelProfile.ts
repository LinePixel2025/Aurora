import type { LlmProviderType } from '@aurora/shared'

export interface ModelProfileTarget {
  protocol: LlmProviderType
  providerId: string
  model: string
}

export const OUTPUT_PROFILE = { version: 'output-1024-v1', maxOutputTokens: 1024 } as const

export function modelProfileTarget(value: string | undefined): ModelProfileTarget | undefined {
  if (!value) return undefined
  const [protocol, providerId, model, extra] = value.split('|')
  if (
    (protocol !== 'openai-compat' && protocol !== 'openai-responses') ||
    !providerId ||
    !model ||
    extra !== undefined ||
    providerId.trim() !== providerId ||
    model.trim() !== model
  )
    return undefined
  return { protocol, providerId, model }
}

/** Runs after final model selection so a provider fallback cannot inherit the previous profile. */
export function modelOutputProfile(
  actual: ModelProfileTarget,
  maxOutputTokens: number,
  target?: ModelProfileTarget,
): typeof OUTPUT_PROFILE | undefined {
  if (
    maxOutputTokens !== 0 ||
    !target ||
    target.protocol !== actual.protocol ||
    target.providerId !== actual.providerId ||
    target.model !== actual.model
  )
    return undefined
  return OUTPUT_PROFILE
}
