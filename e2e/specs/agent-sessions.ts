import { addActiveSessionTerminal, mockLiveSessions } from '../support/liveSessions'
import { MATRIX, mockPtySpawnUniqueIds, openPanel, prepare, setFakeProject, shoot } from '../support/prepare'

// エージェントのセッション一覧（#625）。左にパネル（簡易表示）、右に詳細のタブを開いた 1 枚。
const FULL = { width: 1600, height: 1000 }

describe('screenshots: agent sessions', () => {
  for (const { lang, theme } of MATRIX) {
    it(`agent-sessions ${lang} ${theme}`, async () => {
      await prepare({ lang, theme, ...FULL })
      await mockPtySpawnUniqueIds()
      await mockLiveSessions()
      await setFakeProject()
      await addActiveSessionTerminal()
      await openPanel('sessions')
      await $('[data-testid="sessions-panel"] .session-row').waitForDisplayed({ timeout: 10_000 })
      await $('[data-testid="sessions-open-tab"]').click()
      await $('.agent-sessions .row').waitForDisplayed({ timeout: 10_000 })
      await browser.execute(() => {
        for (const el of document.querySelectorAll<HTMLElement>('.tab-running .spin')) el.style.animation = 'none'
        // 「〜に更新」は撮った時刻が出るので、撮るたびに画像が変わらないよう固定の文言にする。
        const updated = document.querySelector<HTMLElement>('.agent-sessions .updated')
        if (updated) updated.textContent = updated.textContent?.replace(/\d{1,2}:\d{2}:\d{2}/, '10:24:36') ?? ''
      })
      await shoot('agent-sessions', lang, theme)
    })
  }
})
