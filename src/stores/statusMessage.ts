/**
 * Transient status messages displayed in the StatusBar.
 *
 * Used by features like "go to definition" to surface progress / outcome
 * without disrupting the editor flow. Messages auto-dismiss after a
 * configurable duration; "loading" messages stay until replaced or hidden.
 */

import { defineStore } from 'pinia'
import { ref } from 'vue'

export type StatusMessageVariant = 'info' | 'success' | 'warn' | 'error' | 'loading'

/**
 * 通知に添えるボタン（#752 の「元に戻す」）。押すと `run` を呼び、通知を消す。
 * **次の通知が出た時点で一緒に消える**（通知は 1 つしか出ないので、押せる期間は表示と同じ）。
 */
export type StatusMessageAction = { label: string; run: () => void }

export const useStatusMessageStore = defineStore('statusMessage', () => {
  // `text` and `visible` are kept separate so <Transition> can fade out
  // without flashing empty content during the leave animation.
  const text = ref('')
  const variant = ref<StatusMessageVariant>('info')
  const visible = ref(false)
  const action = ref<StatusMessageAction | null>(null)
  let timer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function show(opts: {
    text: string
    variant?: StatusMessageVariant
    durationMs?: number
    action?: StatusMessageAction
  }) {
    clearTimer()
    text.value = opts.text
    variant.value = opts.variant ?? 'info'
    action.value = opts.action ?? null
    visible.value = true
    // Loading messages persist until explicitly replaced or hidden.
    const duration = opts.durationMs ?? 2500
    if (opts.variant !== 'loading' && duration > 0) {
      timer = setTimeout(() => {
        visible.value = false
      }, duration)
    }
  }

  function hide() {
    clearTimer()
    visible.value = false
    action.value = null
  }

  /** 添えたボタンを押す。先に通知を消すので、`run` が次の通知を出してもそれが残る。 */
  function runAction() {
    const current = action.value
    hide()
    current?.run()
  }

  return { text, variant, visible, action, show, hide, runAction }
})
