/**
 * 桌面 token 计量端口（docs/06 §4.0.1 / §4.0.2）。
 *
 * 预算口径只用本地 BPE 估算，帮助在模型窗口内提前裁剪；它不等于 provider 计费。
 * js-tiktoken 与词表留在主进程，agent-core 保持运行时零第三方依赖。
 */
import { getEncoding, type Tiktoken, type TiktokenEncoding } from 'js-tiktoken'
import { conservativeTokenCount, type CountTokens } from '@aurora/agent-core'

const encodings = new Map<TiktokenEncoding, Tiktoken>()

/** 未知模型统一用 cl100k_base；新一代 OpenAI 模型族用 o200k_base。 */
export function encodingNameForModel(model?: string): TiktokenEncoding {
  const normalized = (model ?? '').trim().toLowerCase()
  if (
    normalized.startsWith('gpt-4o') ||
    normalized.startsWith('gpt-4.1') ||
    normalized.startsWith('gpt-5') ||
    normalized.startsWith('o1') ||
    normalized.startsWith('o3') ||
    normalized.startsWith('o4')
  ) {
    return 'o200k_base'
  }
  return 'cl100k_base'
}

function encodingFor(name: TiktokenEncoding): Tiktoken {
  const cached = encodings.get(name)
  if (cached !== undefined) return cached
  const created = getEncoding(name)
  encodings.set(name, created)
  return created
}

export const countTokensWithTiktoken: CountTokens = (text, model) => {
  if (text === '') return 0
  try {
    return encodingFor(encodingNameForModel(model)).encode(text).length
  } catch {
    // 词表初始化或特殊字符异常不能拖垮对话：回落保守估算，仍只服务上下文预算。
    return conservativeTokenCount(text)
  }
}
