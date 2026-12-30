// webdriverio が連れてくる cheerio の差し替え（package.json の `overrides`）。
//
// webdriverio が cheerio を読むのは、BiDi の接続で `getHTML()` を呼んだときだけ。撮影の接続は
// `@wdio/tauri-service` が BiDi を使わない形（`wdio:enforceWebDriverClassic`）にするので、読まれない。
// 本物を入れると domutils や parse5 も付いてきて、cheerio が修正版に対応するまで直せない
// 脆弱性の通知が残る（Dependabot alert 86・89）。
//
// BiDi の接続に変えるなら、`overrides` と `devDependencies` の cheerio の行、このディレクトリを消して
// 本物に戻す。
export function load() {
  throw new Error('cheerio は差し替えてある。戻し方は e2e/stubs/cheerio/index.js')
}
