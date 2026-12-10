/**
 * OSC 7501（Program Status Protocol、#711）の受け口。ターミナル 1 枚につき 1 つ作る
 * （`TerminalTab.vue`）。解析とレコードの規則は `lib/programStatus.ts` が正本。
 *
 * ここが持つのは「受け取ったあとどうするか」:
 *
 * - **タブへ写す**のはレコードのうち 1 件（`ProgramRecords.summary`）。`TerminalTab.programStatus`
 * - **同梱の mod の報告を優先する。** `agentRun` があるあいだは、OSC 7501 を印にも知らせにも
 *   使わない（レコードは持ち続ける）。mod のほうが細かい（許可の確認とセッション id を持つ）。
 *   優先の判定は `types/tab.ts` の `programStatusOf` の 1 か所
 * - **知らせは入力待ちの知らせと同じ出し方**（`useAgentNotice` の `alertTerminal`）で、設定も
 *   同じものに従う: `agentNotify` が `off` なら何もしない、done は `all` のときだけ。
 *   blocked と error は人の手が要るので `off` 以外で知らせる
 * - **知らせの出しすぎを抑える**（仕様の SHOULD）。タブと状態ごとに `NOTIFY_MIN_INTERVAL_MS` に
 *   1 回で、hook か mod が同じターミナルについて直前に知らせていたら出さない（逆向きは
 *   `useAgentNotice` が見る。Claude Code が自分でも OSC 7501 を書く場合の二重の知らせ）。
 *   知らせるのは、報告されたレコードの状態が変わったときだけ
 */

import { t } from '../i18n'
import { createThrottle } from '../lib/errorLog'
import {
  PROBE_REPLY,
  type ProgramRecord,
  ProgramRecords,
  type ProgramState,
  parseOsc7501,
  sameRecord,
} from '../lib/programStatus'
import { windowFocused } from '../lib/window'
import { useSettingsStore } from '../stores/settings'
import { useTabStore } from '../stores/tabs'
import { programStatusOf, type TabOwner, type TerminalTab } from '../types/tab'
import { alertTerminal, noteNotice, recentlyNotified } from './useAgentNotice'

/** 同じタブの同じ状態について、知らせのあいだに空ける最短の間隔。 */
export const NOTIFY_MIN_INTERVAL_MS = 5_000
/** 通知の本文に添える `msg` の長さの上限（仕様は端末が縮めてよいとしている）。 */
const MSG_MAX_CHARS = 200

const throttle = createThrottle(NOTIFY_MIN_INTERVAL_MS)

/** 知らせる状態。 */
type NotifyState = 'blocked' | 'done' | 'error'

/**
 * @param tabId このターミナルのタブ
 * @param reply 対応の確認への返事を pty へ書く口
 */
export function useProgramStatus(tabId: string, reply: (data: string) => void) {
  const records = new ProgramRecords()
  // 移ってきたタブ（#469）の欄には移動元の値が残っているが、レコードは空から始まる。
  // 食い違わせない（残すと、次の報告まで終わった処理の印が出続ける）。
  useTabStore().setProgramStatus(tabId, undefined, undefined)

  /** `registerOscHandler(7501, …)` に渡す。**不正な報告も飲み込む**（画面に出さない）。 */
  function handleOsc(data: string): boolean {
    const parsed = parseOsc7501(data)
    if (!parsed) return true
    if (parsed.type === 'probe') {
      reply(PROBE_REPLY)
      return true
    }
    const before = records.apply(parsed)
    publish(parsed.type === 'report' ? { id: parsed.id, before } : undefined)
    return true
  }

  /** 新しいプロンプト（OSC 133 `A`）とプロセスの終了。working / blocked / idle を落とす。 */
  function dropTransient() {
    if (records.dropTransient()) publish()
  }

  /** 全体のリセット（RIS）。 */
  function reset() {
    if (records.size === 0) return
    records.reset()
    publish()
  }

  /** 入力待ちの印（`awaitingInput`）を自分が立てたか。hook が立てた印を下ろさないため。 */
  let markedAwaiting = false

  /**
   * タブへ写し、要るなら印と知らせを出す。**知らせと印の契機は「いま報告されたレコード」の
   * 状態の変化だけ**（`change`）。要約の変化で判定すると、プロンプトや `clear` で上位の
   * レコードが消えたときに、前から残っていた done / error が新しい出来事として知らされる。
   */
  function publish(change?: { id: string; before: ProgramState | undefined }) {
    const tabStore = useTabStore()
    const tab = tabStore.terminalById(tabId)
    if (!tab) return
    const prev = tab.programStatus
    const next = records.summary()
    const reported = change && records.get(change.id)
    const entered = reported && reported.state !== change.before ? reported.state : undefined
    // mod の報告があるあいだは使わない（優先の判定は `programStatusOf` の 1 か所）。
    const silent =
      !programStatusOf({ agentRun: tab.agentRun, programStatus: reported }) ||
      useSettingsStore().agentNotify === 'off' ||
      (windowFocused.value && tabStore.isTabVisible(tab.id))
    // 見えていない・知らせてよい・状態が変わった、のときだけ印と知らせを出す。
    const fresh = silent ? undefined : entered

    let alert = tab.programAlert
    // 印を立てたレコードが次の報告を出した（新しい実行が始まった）ら下ろす。
    if (change && alert?.id === change.id) alert = undefined
    if (reported && change && (fresh === 'done' || fresh === 'error')) {
      alert = { id: change.id, record: { ...reported, state: fresh } }
    }
    // 進み具合を 1% ずつ知らせるプログラムもあるので、同じ中身なら書かない（タブを描き直さない）。
    if (!sameRecord(prev, next) || alert !== tab.programAlert) tabStore.setProgramStatus(tab.id, next, alert)

    // blocked は入力待ちと同じ印を使う（プロジェクトの緑のドットに集約される）。
    if (fresh === 'blocked') {
      tabStore.markTabAwaiting(tab.id, true)
      markedAwaiting = true
    } else if (markedAwaiting && next?.state !== 'blocked') {
      tabStore.markTabAwaiting(tab.id, false)
      markedAwaiting = false
    }
    if (reported && (fresh === 'blocked' || fresh === 'done' || fresh === 'error')) void notify(tab, reported, fresh)
  }

  return { handleOsc, dropTransient, reset }
}

async function notify(tab: TerminalTab & TabOwner, record: ProgramRecord, state: NotifyState) {
  if (state === 'done' && useSettingsStore().agentNotify !== 'all') return
  const ptyId = tab.ptyId
  // 同じ出来事を hook か mod が先に知らせていた（Claude Code は両方で知らせうる）。
  if (!ptyId || recentlyNotified(ptyId, 'agent')) return
  // 間引きは状態ごと。error の直後の blocked（入力を待っている）を落とさない。
  if (throttle(`${tab.id}:${state}`) === null) return
  noteNotice(ptyId, 'program')
  await alertTerminal(tab, ptyId, programStatusText(record, state), `osc7501:${state}`)
}

/** 通知とタブのツールチップの文言。名前は title → app → 「プログラム」の順。 */
export function programStatusText(record: ProgramRecord, state: ProgramState = record.state): string {
  const name = record.title ?? record.app ?? t('programStatus.program')
  const head =
    state === 'working' && record.progress !== undefined
      ? t('programStatus.workingProgress', { name, progress: record.progress })
      : t(`programStatus.${state}`, { name })
  if (!record.msg) return head
  const msg = record.msg.length > MSG_MAX_CHARS ? `${record.msg.slice(0, MSG_MAX_CHARS)}…` : record.msg
  return `${head}\n${msg}`
}
