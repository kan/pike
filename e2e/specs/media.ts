import {
  CAPTURE_ENV,
  MATRIX,
  mockInvoke,
  openDiff,
  openHistory,
  openImage,
  openPdf,
  prepare,
  setFakeProject,
  shoot,
} from '../support/prepare'
import { MINIMAL_PDF_BASE64 } from '../support/pdfFixture'

// 画像ビューワ / 差分 / ファイル履歴を撮影する。
// 画像は dataUrl 直指定、diff は unified diff 文字列直指定で invoke 不要。
// history のみ git_log_file をモックする。

// --- 画像ビューワ -----------------------------------------------------------
// SVG を data URL にして <img> で表示する（raster 画像の代替。width/height を持つので
// naturalWidth も定まる）。
const IMAGE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="280" viewBox="0 0 420 280">',
  '  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
  '    <stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#06b6d4"/>',
  '  </linearGradient></defs>',
  '  <rect width="420" height="280" fill="url(#g)"/>',
  '  <circle cx="130" cy="140" r="70" fill="#ffffff" opacity="0.85"/>',
  '  <rect x="230" y="80" width="120" height="120" rx="18" fill="#ffffff" opacity="0.85"/>',
  // 書体は名指しする（#506。`sans-serif` は OS の表示言語で変わり、英語版の Windows では Arial になる）
  `  <text x="210" y="255" font-size="20" font-family="${CAPTURE_ENV.uiFont}, sans-serif" text-anchor="middle" fill="#ffffff">Pike image viewer</text>`,
  '</svg>',
].join('')
const IMAGE_DATA_URL = `data:image/svg+xml,${encodeURIComponent(IMAGE_SVG)}`

describe('screenshots: image viewer', () => {
  for (const { lang, theme } of MATRIX) {
    it(`image-viewer ${lang} ${theme}`, async () => {
      await prepare({ lang, theme })
      await setFakeProject()
      await openImage({ path: 'assets/banner.png', dataUrl: IMAGE_DATA_URL })
      await $('.preview-tab img').waitForDisplayed({ timeout: 10_000 })
      await shoot('image-viewer', lang, theme)
    })
  }
})

// --- 差分タブ ---------------------------------------------------------------
// **hunk は 2 つにし、1 つ目をファイルの途中から始める。** 省略された行を広げる帯（#285）は
// hunk と hunk のあいだと先頭にしか出ないので、1 行目から始まる 1 つの hunk では 1 本も
// 出ない。マニュアル（git.md）が帯を説明しているのに、写っていない状態になっていた。
const DIFF_SAMPLE = [
  'diff --git a/src/lib/format.ts b/src/lib/format.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/lib/format.ts',
  '+++ b/src/lib/format.ts',
  '@@ -12,9 +12,10 @@ import { formatDistanceToNow } from "./time"',
  ' export function formatTokens(n: number): string {',
  '   if (n < 1000) return String(n)',
  '   if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`',
  '-  return `${(n / 1_000_000).toFixed(1)}M`',
  '+  return `${(n / 1_000_000).toFixed(2)}M`',
  ' }',
  ' ',
  ' export function formatCost(usd: number): string {',
  '-  return `$${usd.toFixed(2)}`',
  '+  if (usd < 0.01) return `<$0.01`',
  '+  return `$${usd.toFixed(2)}`',
  ' }',
  '@@ -48,7 +49,7 @@ export function formatCost(usd: number): string {',
  ' export function formatDuration(ms: number): string {',
  '   if (ms < 1000) return `${ms}ms`',
  '   const s = ms / 1000',
  '-  if (s < 60) return `${s.toFixed(1)}s`',
  '+  if (s < 60) return `${s.toFixed(2)}s`',
  '   return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`',
  ' }',
  '',
].join('\n')

describe('screenshots: diff tab', () => {
  for (const { lang, theme } of MATRIX) {
    it(`diff-tab ${lang} ${theme}`, async () => {
      await prepare({ lang, theme })
      await setFakeProject()
      await openDiff({ filePath: 'src/lib/format.ts', diff: DIFF_SAMPLE })
      await $('.diff-row').waitForDisplayed({ timeout: 10_000 })
      await shoot('diff-tab', lang, theme)
    })
  }
})

// --- ファイル履歴タブ -------------------------------------------------------
const FILE_LOG = [
  {
    hash: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    parents: ['b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1'],
    refs: 'HEAD -> main',
    author: 'Kan Fushihara',
    date: '2026-01-06 14:32',
    message: 'feat: トークン数のフォーマットを M 単位まで対応',
  },
  {
    hash: 'b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1',
    parents: ['c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2'],
    refs: '',
    author: 'Kan Fushihara',
    date: '2026-01-04 10:05',
    message: 'refactor: format ヘルパーを lib へ切り出し',
  },
  {
    hash: 'c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2',
    parents: [],
    refs: 'v0.23.0',
    author: 'Kan Fushihara',
    date: '2026-01-02 21:40',
    message: 'chore: 初期化',
  },
]

describe('screenshots: history tab', () => {
  for (const { lang, theme } of MATRIX) {
    it(`history-tab ${lang} ${theme}`, async () => {
      await prepare({ lang, theme })
      await mockInvoke('git_log_file', FILE_LOG)
      await setFakeProject()
      await openHistory({ filePath: 'src/lib/format.ts' })
      await $('.commit-row').waitForDisplayed({ timeout: 10_000 })
      await shoot('history-tab', lang, theme)
    })
  }
})

// --- PDF タブ ---------------------------------------------------------------
// PdfTab は fs_read_file_base64 の base64 を data:application/pdf として iframe に流す。
// WebView2 内蔵 PDF ビューワの描画が saveScreenshot に写るかはここで検証する。
//
// ビューワのツールバーは、ページが出たあとに上から滑り込む。iframe の中は別の文書で要素を
// 待てず、滑り込みは撮影用の CSS でも止まらないので、撮った画像で判定する。固定の待ち時間に
// すると、遅いランナーでツールバーの無い画像が撮れる（v0.84.0 の撮影で起きた）。

// ツールバーの帯（iframe の上端から 10〜30 CSS px。右端のヘルプボタンは除く）に、背景と違う色の
// 画素（アイコンとページ番号）があるか。出ていないあいだは、帯がビューワの背景の 1 色になる。
async function hasPdfToolbar(png: string): Promise<boolean> {
  return browser.execute(async (b64) => {
    const frame = document.querySelector('.pdf-frame')?.getBoundingClientRect()
    if (!frame) return false
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const scale = img.naturalWidth / window.innerWidth
    const w = Math.floor((frame.width - 60) * scale)
    const h = Math.floor(20 * scale)
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return false
    ctx.drawImage(img, frame.left * scale, (frame.top + 10) * scale, w, h, 0, 0, w, h)
    const { data } = ctx.getImageData(0, 0, w, h)
    let drawn = 0
    for (let i = 0; i < data.length; i += 4) {
      const diff =
        Math.abs(data[i] - data[0]) + Math.abs(data[i + 1] - data[1]) + Math.abs(data[i + 2] - data[2])
      if (diff > 150) drawn++
    }
    return drawn > 200
  }, png)
}

// ツールバーが出て、続けて撮った 2 枚が同じになる（滑り込みが終わる）まで待つ。
async function waitForPdfViewer(): Promise<void> {
  let previous = ''
  await browser.waitUntil(
    async () => {
      const shot = await browser.takeScreenshot()
      const still = shot === previous
      previous = shot
      return still && (await hasPdfToolbar(shot))
    },
    { timeout: 20_000, interval: 300, timeoutMsg: 'PDF ビューワのツールバーが出ない' },
  )
}

describe('screenshots: pdf tab', () => {
  for (const { lang, theme } of MATRIX) {
    it(`pdf-tab ${lang} ${theme}`, async () => {
      await prepare({ lang, theme })
      await mockInvoke('fs_read_file_base64', MINIMAL_PDF_BASE64)
      await setFakeProject()
      await openPdf({ path: 'docs/spec.pdf' })
      await $('.pdf-frame').waitForDisplayed({ timeout: 10_000 })
      await waitForPdfViewer()
      await shoot('pdf-tab', lang, theme)
    })
  }
})
