import { defineStore } from 'pinia'
import { reactive, watch } from 'vue'
import { useDragAndDrop } from '../composables/useDragAndDrop'
import { globalMode } from '../lib/window'
import { isSidebarPanel, type SidebarPanel, type SidebarSide } from '../types/tab'
import { useSettingsStore } from './settings'

/**
 * 開いているパネルと幅を覚える鍵。**左は #749 より前の鍵のまま**（右に何も置かない人の
 * 状態をそのまま引き継ぐ）。右は別の鍵に持つ。どちらもマシンローカルで同期しない。
 */
const KEYS: Record<SidebarSide, { active: string; width: string }> = {
  left: { active: 'pike:activePanel', width: 'pike:panelWidth' },
  right: { active: 'pike:activePanel:right', width: 'pike:panelWidth:right' },
}
const DEFAULT_PANEL_WIDTH = 250
const PANEL_MIN_WIDTH = 150
export const PANEL_MAX_WIDTH = 600

const SIDEBAR_SIDES: readonly SidebarSide[] = ['left', 'right']

export function otherSide(side: SidebarSide): SidebarSide {
  return side === 'left' ? 'right' : 'left'
}

function savedPanel(side: SidebarSide): SidebarPanel | null {
  const saved = localStorage.getItem(KEYS[side].active)
  // 消したパネルの名前が残っていることがあるので、開く前に一覧と突き合わせる。
  return saved && isSidebarPanel(saved) ? saved : null
}

function savedWidth(side: SidebarSide): number {
  return parseInt(localStorage.getItem(KEYS[side].width) ?? '', 10) || DEFAULT_PANEL_WIDTH
}

/**
 * サイドバーの開閉と幅（#749 で左右の 2 つになった）。**パネルの置き場は設定の
 * `sidebarIcons` の `side` が決め、ここは持たない**（同期の対象なので、置き場を 2 か所に
 * 持つと食い違う）。パネルを開く経路（アイコン・パレット・キー・E2E）は `togglePanel` /
 * `openPanel` にパネルだけを渡し、どちらの側を開くかはここが決める。
 */
export const useSidebarStore = defineStore('sidebar', () => {
  const settings = useSettingsStore()

  /** 左右それぞれで開いているパネル（閉じていれば null）。 */
  const open = reactive<Record<SidebarSide, SidebarPanel | null>>({
    left: savedPanel('left'),
    right: savedPanel('right'),
  })
  const widths = reactive<Record<SidebarSide, number>>({
    left: savedWidth('left'),
    right: savedWidth('right'),
  })

  /**
   * アイコンの並べ替え中のパネル（#749）。**左右の列で共有する**: 列ごとに
   * `useDragAndDrop` を呼ぶと、掴んだ列と落とす列で値が別になり、列をまたぐドラッグだけが
   * 無言で効かない（`composables/useTabDrag.ts` と同じ事情）。
   */
  const iconDrag = useDragAndDrop<SidebarPanel>()

  function sideOf(panel: SidebarPanel): SidebarSide {
    return settings.sidebarIconSide(panel)
  }

  /** そのパネルが左右のどちらかに見えているか。「見ているあいだだけ取り直す」の判定に使う。 */
  function isVisible(panel: SidebarPanel): boolean {
    return open.left === panel || open.right === panel
  }

  function togglePanel(panel: SidebarPanel) {
    const side = sideOf(panel)
    setPanel(side, open[side] === panel ? null : panel)
  }

  /** 開くだけ（既に開いていても閉じない）。キーで開く検索（#307）と E2E が使う。 */
  function openPanel(panel: SidebarPanel) {
    setPanel(sideOf(panel), panel)
  }

  function closeAll() {
    for (const side of SIDEBAR_SIDES) setPanel(side, null)
  }

  /**
   * 使えないパネルから逃がす（#353）。**覚えている選択（`pike:activePanel`）は書き換えない。**
   *
   * 人が選んだわけではないので、ここで書くと**非対応のプロジェクトを開くたびに、覚えている
   * 選択が上書きされる**（起動時にも起きるので、issue パネルを常用する人からは「選択を
   * 覚える機能」が失われる）。表示だけ移して、覚えているほうは人が選んだときだけ動かす。
   */
  function fallbackPanel(side: SidebarSide, panel: SidebarPanel | null) {
    open[side] = panel
  }

  function setPanel(side: SidebarSide, panel: SidebarPanel | null) {
    open[side] = panel
    if (panel) {
      localStorage.setItem(KEYS[side].active, panel)
    } else {
      localStorage.removeItem(KEYS[side].active)
    }
  }

  /**
   * 開いているパネルの置き場が変わったら、移った先で開き直す（#749）。右クリックの
   * 「右へ移す」・列をまたぐドラッグ・同期で届いた割り振りのどれでも起きるので、呼び出し側
   * ではなく設定の変化を見る。起動時にも 1 回見る（覚えている開閉と、その後に同期で変わった
   * 割り振りが食い違うことがある）。
   */
  //
  // **新しく**隠れたパネルもここで閉じる（#364）。開いたままだと、アイコンの無いパネルが
  // 残って閉じる入口が見えなくなる。**「隠れているパネルが開いている」を条件にしないこと**:
  // パレットで隠したパネルを開いた瞬間に閉じてしまう（隠したパネルも使える、という方針に反する）。
  //
  // **移った先で開いているパネルは閉じない**（起動時や同期で、利用者が開いていたものを黙って
  // 置き換えない）。先に両側から出ていくものを外してから入れるので、左右で入れ替わった 2 つは
  // どちらも残る。移った先が埋まっていれば、移ったパネルは閉じる。
  //
  // **グローバルモードのウィンドウでは何もしない**（サイドバーを持たないのに起動時の値で
  // `pike:activePanel` を書き、プロジェクトのウィンドウが覚えた選択を潰す）。
  watch(
    () => settings.sidebarIcons,
    (now, prev) => {
      if (globalMode.value) return
      const moving: [SidebarSide, SidebarPanel][] = []
      for (const side of SIDEBAR_SIDES) {
        const panel = open[side]
        if (!panel) continue
        const hiddenNow = now.some((i) => i.panel === panel && i.hidden)
        const hiddenBefore = prev?.some((i) => i.panel === panel && i.hidden) ?? hiddenNow
        if (hiddenNow && !hiddenBefore) setPanel(side, null)
        else if (sideOf(panel) !== side) moving.push([side, panel])
      }
      for (const [side] of moving) setPanel(side, null)
      for (const [side, panel] of moving) {
        if (!open[otherSide(side)]) setPanel(otherSide(side), panel)
      }
    },
    { immediate: true },
  )

  const saveTimers: Partial<Record<SidebarSide, ReturnType<typeof setTimeout>>> = {}

  /** 幅を変える。`max` は呼ぶ側が作業領域を残すために絞った上限（既定は `PANEL_MAX_WIDTH`）。 */
  function setPanelWidth(side: SidebarSide, width: number, max = PANEL_MAX_WIDTH) {
    widths[side] = Math.max(PANEL_MIN_WIDTH, Math.min(max, width))
    clearTimeout(saveTimers[side])
    saveTimers[side] = setTimeout(() => {
      localStorage.setItem(KEYS[side].width, String(widths[side]))
    }, 300)
  }

  return {
    open,
    widths,
    draggingIcon: iconDrag.dragId,
    startIconDrag: iconDrag.startDrag,
    endIconDrag: iconDrag.resetDrag,
    sideOf,
    isVisible,
    togglePanel,
    openPanel,
    closeAll,
    setPanel,
    fallbackPanel,
    setPanelWidth,
  }
})
