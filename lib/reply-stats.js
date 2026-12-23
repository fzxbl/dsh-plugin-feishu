// 单张回复的计数与进度面板分开。关闭面板时也能统计，不保存工具名、参数或结果。
import { toolCallId, toolSucceeded } from './progress.js'

const valid = value => Number.isSafeInteger(value) && value >= 0

function count(value) {
  if (!valid(value)) return '—'
  if (value < 1_000) return String(value)
  // 先舍入再判断单位，避免在百万边界显示 1000k。
  const thousands = Math.round(value / 100) / 10
  if (thousands < 1_000) return thousands + 'k'
  return Math.round(value / 100_000) / 10 + 'M'
}

function compactDuration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return [hours && hours + 'h', minutes && minutes + 'm', seconds % 60 + 's'].filter(Boolean).join(' ')
}

export class ReplyStats {
  rounds = 0
  calls = new Map()
  succeeded = 0
  failed = 0
  input = 0
  output = 0
  total = 0
  reported = 0
  missing = false

  trackCall(data) {
    const id = toolCallId(data)
    if (!id || this.calls.has(id)) return false
    this.calls.set(id, 'pending')
    return true
  }

  trackResult(data) {
    const id = toolCallId(data)
    if (this.calls.get(id) !== 'pending') return false
    const ok = toolSucceeded(data)
    this.calls.set(id, ok ? 'success' : 'failed')
    if (ok) this.succeeded++
    else this.failed++
    return true
  }

  summary(elapsedMs) {
    return `💭 ${this.rounds} · 🔧 ${this.calls.size} · ✅ ${this.succeeded} · ❌ ${this.failed} · ${compactDuration(elapsedMs)}`
  }

  // DSH 每次请求的 usage 是累计快照。只在提交时取最后一份，输出已含推理。
  recordUsage(usage) {
    this.lastInput = undefined
    if (!valid(usage?.inputTokens) || !valid(usage.outputTokens)) {
      this.missing = true
      return
    }
    const read = valid(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
    const write = valid(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
    this.lastInput = usage.inputTokens + read + write
    this.input += this.lastInput
    this.output += usage.outputTokens
    this.total += valid(usage.totalTokens) ? usage.totalTokens : this.lastInput + usage.outputTokens
    this.reported++
  }

  footer({ model, contextWindow, projectedTokens, pressureTokens } = {}) {
    const tokens = this.reported
      ? count(this.total) + '（输入 ' + count(this.input) + ' · 输出 ' + count(this.output) + '）' + (this.missing ? '（部分）' : '')
      : '—'
    // 与 DSH 对话页一致，优先取压缩后的预估占用。没有投影时用末次请求的输入。
    const used = projectedTokens ?? pressureTokens ?? this.lastInput
    const capacity = valid(contextWindow) && contextWindow > 0 ? contextWindow : undefined
    const percent = valid(used) && capacity ? '（' + Math.min(100, Math.round(used / capacity * 100)) + '%）' : ''
    const name = typeof model === 'string' ? model.trim().replace(/\s+/g, ' ') : ''
    return 'Token ' + tokens + '\n上下文 ' + count(used) + '/ ' + count(capacity) + percent + ' · ' + (name || '—')
  }
}
