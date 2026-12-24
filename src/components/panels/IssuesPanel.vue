<script setup lang="ts">
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  GitPullRequestDraft,
  UserCheck,
  UserX,
} from 'lucide-vue-next'
import { type Component, computed, ref, useTemplateRef, watch } from 'vue'
import { useAnchoredPopup } from '../../composables/useAnchoredPopup'
import { injectIssuePrompt } from '../../composables/useTerminalInject'
import { useI18n } from '../../i18n'
import { closeIssueOrPr, mergePullRequest } from '../../lib/issueActions'
import { ISSUE_KIND_TEXT, issueAgentPrompt } from '../../lib/issuePrompt'
import { openUrlWithConfirm } from '../../lib/openUrl'
import { useOverlay } from '../../lib/overlay'
import { relativeDate } from '../../lib/paths'
import { projectColorValue } from '../../lib/projectColors'
import { useIssuesStore } from '../../stores/issues'
import { useProjectStore } from '../../stores/project'
import { useSidebarStore } from '../../stores/sidebar'
import { useTabStore } from '../../stores/tabs'
import type { CheckState, IssueSummary, ReviewState } from '../../types/issues'
import ListErrorStrip from '../ListErrorStrip.vue'

const { t } = useI18n()
const sidebar = useSidebarStore()
const issuesStore = useIssuesStore()
const projectStore = useProjectStore()
const tabStore = useTabStore()

// 取得はパネルを見せたときと明示更新のときだけ（#278）。プロジェクトの id と root をキーに
// 含めるのは、一覧の鍵に入っているため（開いたまま変わると、他に誰も取りに行かず空のまま座る）。
// 残してある一覧が新しければ取り直さない（`ensureLoaded`、#795）。
//
// **`visible` もキーに入れる。** サイドバーのアイコンは隠れてもこのパネルは残る
// （開いているパネルは localStorage に残るし、パレットからも開ける）ので、条件を見ずに
// 取ると **GitHub でないプロジェクトや `gh` の無い環境で `gh issue list` が走る**。
// 検出は開いたあとに終わることもあるので、真になった時点でも取りに行く。
//
// **種類（issue / PR、#413）もキーに入れる。** 取得済みかどうかは種類ごとなので、初めて
// PR へ切り替えたときはここが取りに行く。
watch(
  [
    () => sidebar.isVisible('issues'),
    () => projectStore.currentProject?.id,
    () => projectStore.currentProject?.root,
    () => issuesStore.visible,
    () => issuesStore.kind,
  ],
  ([shown, , , visible]) => {
    if (shown && visible) void issuesStore.ensureLoaded()
  },
  { immediate: true },
)

interface IssueRow {
  issue: IssueSummary
  since: string
  /** 行のツールチップ。**`issue.title`（本文の題名）と紛れないよう別の名前にしてある。** */
  tooltip: string
  /** ラベルは**色のドットだけ**で出す。名前はツールチップにまとめてある。 */
  dots: { name: string; style: Record<string, string> }[]
  /** 字下げ（ツリー表示、#278）。フラットでは常に 0。 */
  depth: number
  hasChildren: boolean
  collapsed: boolean
}

/**
 * PR の CI の状態（#413）のアイコンと文言。**行にはアイコンだけ**を出し、文言はツールチップに
 * 畳む（ラベルのドットと同じ理由で、パネルの幅ではタイトルが隠れる）。
 */
const CHECK_ICON = {
  success: CircleCheck,
  failure: CircleX,
  pending: CircleDashed,
} as const satisfies Record<CheckState, Component>
const CHECK_LABEL = {
  success: 'issues.checksSuccess',
  failure: 'issues.checksFailure',
  pending: 'issues.checksPending',
} as const satisfies Record<CheckState, string>

/** PR のレビューの状態（#605）。CI と同じく、行にはアイコンだけを出して文言はツールチップへ。 */
const REVIEW_ICON = { approved: UserCheck, changesRequested: UserX } as const satisfies Record<ReviewState, Component>
const REVIEW_LABEL = {
  approved: 'issues.reviewApproved',
  changesRequested: 'issues.reviewChangesRequested',
} as const satisfies Record<ReviewState, string>

/**
 * issue ごとの整形（相対時刻・ツールチップ・ラベル色）。**入力は一覧そのもの**で、絞り込みにも
 * 木の形にも依存させない: 絞り込み欄はこのコンポーネントの `v-model` なので、依存させると
 * 打鍵のたびに全行の日付整形と色の検証をやり直すことになる。ここが再計算されるのは取得した
 * ときと UI 言語を変えたときだけ（`relativeDate` が `t()` を通るので locale には追従する）。
 */
const formatted = computed(() => {
  const map = new Map<number, { since: string; tooltip: string; dots: IssueRow['dots'] }>()
  for (const issue of issuesStore.issues) {
    const since = relativeDate(issue.updatedAt)
    const names = issue.labels.map((l) => l.name).join(', ')
    map.set(issue.number, {
      since,
      // ラベル名はここに畳む。ドットだけでは何のラベルか読めないので、行の情報は
      // ツールチップで揃えて出す。
      tooltip: [
        `#${issue.number} ${issue.title}`,
        `${issue.author} · ${since}`,
        issue.draft ? t('issues.draft') : '',
        issue.review ? t(REVIEW_LABEL[issue.review]) : '',
        issue.checks ? t(CHECK_LABEL[issue.checks]) : '',
        names,
      ]
        .filter(Boolean)
        .join('\n'),
      dots: issue.labels.map((l) => ({ name: l.name, style: dotStyle(l.color) })),
    })
  }
  return map
})

/**
 * 描く行。木の形と畳み具合はストアが決め、ここは整形済みの値を貼るだけ。
 *
 * `formatted` は同じ `issues` から作るので、`get` が外れることはない（`!` を使わないのは
 * 型の都合だけで、`?? []` の側は到達しない）。
 */
const rows = computed<IssueRow[]>(() =>
  issuesStore.rows.flatMap(({ issue, depth, hasChildren }) => {
    const f = formatted.value.get(issue.number)
    return f ? [{ ...f, issue, depth, hasChildren, collapsed: issuesStore.collapsed.has(issue.number) }] : []
  }),
)

/**
 * GitHub のラベル色（`#` 無しの 6 桁 hex）。**綴りの検証は `projectColorValue` に任せる**:
 * 任意の CSS 値が style バインドへ届かないようにする規則はあそこが持っていて、写すと
 * 許容する綴りを変えたときに片方だけ古くなる。
 */
function dotStyle(color: string): Record<string, string> {
  return { background: projectColorValue(`#${color}`) ?? 'var(--text-secondary)' }
}

/** 種類（issue / PR、#413）で変わる文言のキー。表の正本は `lib/issuePrompt.ts`。 */
const text = computed(() => ISSUE_KIND_TEXT[issuesStore.kind])

/** 何も出す行が無いときの文言。**判断を 1 箇所にまとめる**（テンプレートに散らすと、
 *  状態を足すときに 3 箇所を見ることになる）。 */
const emptyMessage = computed(() => {
  if (rows.value.length > 0) return null
  if (issuesStore.loading) return t('common.loading')
  // 失敗しているときは黙る。エラー帯の下に「open な issue はありません」を並べると、
  // その帯が防ぐはずだった「0 件との区別が付かない」に半分戻る。
  if (issuesStore.error) return null
  if (issuesStore.issues.length === 0) return t(text.value.empty)
  // 出せるのが隠すラベル（#531）の issue だけなら、「一致しない」とは言わない（ヘッダのボタンで出せる）。
  if (issuesStore.emptyBecauseHidden) return t('issues.onlyHidden')
  return t(text.value.noMatch)
})

/**
 * 行をクリックしたら、その issue の GitHub のページをブラウザのタブで開く（#379）。
 * コメントやラベルの操作は GitHub でするので、最初からそちらを開けば行き来が減る。
 * **確認は挟まない**: Pike の中でタブを開くだけなので、外部 URL を開く規約の対象外。
 */
function open(issue: IssueSummary) {
  tabStore.addBrowserTab(issue.url)
}

/**
 * `gh` で取った本文を描く読み取り専用の issue タブ（#278）。GitHub にログインせずに軽く読みたい
 * とき用に、右クリックメニューに残す（#379）。
 */
function openReadOnly(issue: IssueSummary) {
  tabStore.addIssueTab(issue.number)
}

/**
 * 「この issue に着手して」（PR の一覧では「マージしたいのでレビューして」、#413）をターミナルの
 * エージェントへ注入する（#336）。Problems の 🤖 と同じ形で、**送る内容の判断は
 * `composables/useTerminalInject.ts` の `injectIssuePrompt` が正本**（issue タブの同じボタンと共有する）。
 */
function askAgent(issue: IssueSummary) {
  void injectIssuePrompt(issuesStore.kind, issue.number, issue.title)
}

/**
 * 行の右クリックメニュー（#336）。**行のクリック（タブで開く）とホバーの 🤖 は残す**:
 * よく使う 2 つは 1 手で届くほうがよく、メニューはその上位集合になる。
 *
 * 位置決めは他のメニューと同じ `useAnchoredPopup`（測ってから置く。#204）。器の見た目は
 * `theme.css` の `.panel-ctx-menu` で、ファイルツリーと Git のメニューと共有する。
 */
const ctxIssue = ref<IssueSummary | null>(null)
// 手前に浮くものは数える（#396。ブラウザのタブの子 webview を隠すため）。
useOverlay(() => ctxIssue.value !== null)
const { style: ctxStyle, placeAt: placeCtx, reset: resetCtx } = useAnchoredPopup(useTemplateRef<HTMLElement>('ctxEl'))

async function openCtx(e: MouseEvent, issue: IssueSummary) {
  e.preventDefault()
  ctxIssue.value = issue
  resetCtx()
  await placeCtx({ x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', closeCtx, { once: true })
}

function closeCtx() {
  ctxIssue.value = null
  resetCtx()
}

/** 項目は「閉じてから実行」で揃える。開いたまま確認ダイアログが出る形にしない。 */
function runCtx(action: (issue: IssueSummary) => void) {
  const issue = ctxIssue.value
  closeCtx()
  if (issue) action(issue)
}

/**
 * 指示文をクリップボードへ（#336）。**文字列の流し込みが効かないエージェント向けの逃げ道**で、
 * 送る側と同じ文面を人が自分で貼れるようにしてある（正本は `lib/issuePrompt.ts`）。
 */
function copyPrompt(issue: IssueSummary) {
  navigator.clipboard.writeText(issueAgentPrompt(issuesStore.kind, issue.number, issue.title)).catch(() => {})
}
</script>

<template>
  <div class="issues-panel" data-testid="issues-panel">
    <!--
      条件を満たさないときは、2 つの条件をそのまま言う。**状態を推測して出し分けない**:
      origin の取得も `gh` の検出も非同期なので、「GitHub ではありません」を先に出すと
      起動直後に一瞬それが見える。この 1 文はどの段階でも正しい。
    -->
    <div v-if="!issuesStore.visible" class="empty">{{ t('issues.unavailable') }}</div>
    <template v-else>
      <!-- issue と PR は混ぜずに切り替える（#413）。見た目はアウトラインの上部のタブと共有。 -->
      <div class="panel-tabs kind-tabs">
        <button
          class="panel-tab"
          :class="{ active: issuesStore.kind === 'issue' }"
          data-testid="issues-kind-issue"
          @click="issuesStore.setKind('issue')"
        >
          {{ t('issues.kindIssues') }}
        </button>
        <button
          class="panel-tab"
          :class="{ active: issuesStore.kind === 'pr' }"
          data-testid="issues-kind-pr"
          @click="issuesStore.setKind('pr')"
        >
          {{ t('issues.kindPulls') }}
        </button>
      </div>
      <input
        v-model="issuesStore.filter"
        class="panel-filter"
        type="text"
        :placeholder="t('issues.filterPlaceholder')"
        spellcheck="false"
      />
      <!--
        未インストール・未認証・権限なしはどれも 0 件になるので、理由を出さないと「issue が
        無い」と見分けが付かない（`ProviderRun.error` と同じ考え方）。2 行目は実行した行。
      -->
      <ListErrorStrip v-if="issuesStore.error" :error="issuesStore.error" :shown-since="issuesStore.shownSince" />
      <div v-if="emptyMessage" class="empty">{{ emptyMessage }}</div>
      <div
        v-for="row in rows"
        :key="row.issue.number"
        class="issue-item"
        :title="row.tooltip"
        :style="{ paddingLeft: `${12 + row.depth * 12}px` }"
        @click="open(row.issue)"
        @contextmenu="openCtx($event, row.issue)"
      >
        <!-- chevron は子を持つ行だけ。持たない行にも枠を残して番号の位置を揃える。 -->
        <span
          v-if="row.hasChildren"
          class="tree-chevron issue-caret"
          @click.stop="issuesStore.toggleCollapsed(row.issue.number)"
        >
          <ChevronRight v-if="row.collapsed" :size="12" :stroke-width="2" />
          <ChevronDown v-else :size="12" :stroke-width="2" />
        </span>
        <span v-else-if="issuesStore.treeView" class="tree-chevron-space" />
        <span class="issue-number">#{{ row.issue.number }}</span>
        <!--
          ドラフトの PR（#605）。題名を淡くするだけでは色の差しか手がかりが無いので、題名の前に
          アイコンも出す。文字のバッジにしないのは、パネルの幅（既定 250px）ではタイトルが隠れるため。
        -->
        <GitPullRequestDraft v-if="row.issue.draft" class="issue-draft" :size="12" :stroke-width="2" />
        <span class="issue-title" :class="{ draft: row.issue.draft }">{{ row.issue.title }}</span>
        <span v-for="dot in row.dots" :key="dot.name" class="issue-dot" :style="dot.style" />
        <!-- レビューの状態（#605）。CI の丸いアイコンと形を分けて、人のアイコンにする。 -->
        <component
          :is="REVIEW_ICON[row.issue.review]"
          v-if="row.issue.review"
          class="issue-review"
          :class="row.issue.review"
          :size="12"
          :stroke-width="2"
        />
        <component
          :is="CHECK_ICON[row.issue.checks]"
          v-if="row.issue.checks"
          class="issue-checks"
          :class="row.issue.checks"
          :size="12"
          :stroke-width="2"
        />
        <span class="issue-since">{{ row.since }}</span>
        <!-- ホバーで出る 🤖（Problems の行と同じ）。行のクリックはタブを開くので `.stop`。 -->
        <button
          class="row-action"
          :title="t(text.action)"
          @click.stop="askAgent(row.issue)"
        >
          <Bot :size="13" :stroke-width="2" />
        </button>
      </div>

      <!-- 右クリックメニュー（#336）。行のクリックとホバーの 🤖 の上位集合。 -->
      <Teleport to="body">
        <div
          v-if="ctxIssue"
          ref="ctxEl"
          class="panel-ctx-menu popup-surface"
          :style="ctxStyle"
          @mousedown.stop
        >
          <button @click="runCtx(open)">{{ t('issues.openBrowserTab') }}</button>
          <!-- PR でも出す（#413）: `gh issue view` は PR の番号でも本文と会話のコメントを返す
               （レビューのコメントと差分は載らない）。 -->
          <button @click="runCtx(openReadOnly)">{{ t('issues.openTab') }}</button>
          <!-- 外部ブラウザへ出るので確認を挟む（外部 URL を開く規約、#311）。 -->
          <button @click="runCtx((i) => openUrlWithConfirm(i.url))">{{ t('issues.openInBrowser') }}</button>
          <div class="ctx-separator"></div>
          <button @click="runCtx(askAgent)">{{ t(text.action) }}</button>
          <button @click="runCtx(copyPrompt)">{{ t(text.copy) }}</button>
          <!-- 状態を変える操作（#450）。どれも確認を挟む（`lib/issueActions.ts`）。クローズは
               取り消しにくいので赤くする（Git の `--force-with-lease` と同じ扱い）。 -->
          <div class="ctx-separator"></div>
          <button v-if="issuesStore.kind === 'pr'" :disabled="issuesStore.acting" @click="runCtx(mergePullRequest)">
            {{ t('issues.merge') }}
          </button>
          <button
            class="danger"
            :disabled="issuesStore.acting"
            @click="runCtx((i) => closeIssueOrPr(issuesStore.kind, i))"
          >
            {{ t('issues.close') }}
          </button>
        </div>
      </Teleport>
    </template>
  </div>
</template>

<style scoped>
/* スクロールはサイドバーの `.panel-content` に任せる（自分で持つと二重になる）。 */
.issues-panel {
  padding: 4px 0;
}

/* 様式は共有の `.panel-tabs`（`theme.css`）。`.panel-content` の padding とルートの上の
   padding を打ち消して、アウトラインと同じくパネルの端から端まで張る（同じ変数で組むこと）。 */
.kind-tabs {
  margin: calc(-1 * var(--panel-pad) - 4px) calc(-1 * var(--panel-scrollbar-size)) 6px calc(-1 * var(--panel-pad));
}

/* 絞り込み欄とエラー帯は共有の `.panel-filter` / `.panel-error-strip`（`theme.css`）。 */

.empty {
  padding: 12px;
  color: var(--text-secondary);
  font-size: 12px;
  text-align: center;
}

.issue-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  cursor: pointer;
  font-size: 13px;
  color: var(--text-primary);
}

.issue-item:hover {
  background: var(--bg-tertiary);
}

/* 枠と色は共有の `.tree-chevron`（`theme.css`）。ここに残すのは issue パネル固有の
   詰めと、行ではなく chevron だけがクリックの対象だという合図（行はブラウザで開く）。 */
.issue-caret {
  margin-right: -2px;
}

.issue-caret:hover {
  color: var(--text-primary);
}

.issue-number {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-secondary);
}

.issue-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.issue-title.draft {
  color: var(--text-secondary);
}

/* ラベルは色のドットだけ。名前を並べるとタイトルが隠れる（パネルは既定 250px）。 */
.issue-dot {
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

/* gap が 6px だと 2 つ目以降が離れて見えるので、ドット同士は詰める。**`:first-of-type` は
   使えない**: 行の子は全部 `span` なので「最初の span」は caret か番号になり、この規則が
   1 つ目のドットにも当たってタイトル側へ食い込む。 */
.issue-dot + .issue-dot {
  margin-left: -3px;
}

/* CI の状態（#413）。実行中は色を付けない（結果が出ていないので、注意を引く理由が無い）。 */
.issue-checks {
  flex-shrink: 0;
  color: var(--text-secondary);
}

.issue-checks.success {
  color: var(--success);
}

.issue-checks.failure {
  color: var(--danger);
}

/* ドラフトの印（#605）。淡くした題名と同じ色で、題名の一部として読ませる。 */
.issue-draft {
  flex-shrink: 0;
  color: var(--text-secondary);
}

/* レビューの状態（#605）。CI と同じ色の意味（緑が先へ進める、赤が止まっている）。 */
.issue-review {
  flex-shrink: 0;
}

.issue-review.approved {
  color: var(--success);
}

.issue-review.changesRequested {
  color: var(--danger);
}

.issue-since {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-secondary);
}

/* ボタン本体は共有の `.row-action`（`theme.css`）。ここに残すのは出す契機だけ。 */
.issue-item:hover .row-action {
  opacity: 1;
}

</style>
