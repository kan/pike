import { basename, isImageFile } from './paths'

/**
 * ファイル名（と任意で 1 行目）→ **種別のキー**（#347 / #348）。
 *
 * **Pike が「このファイルは何か」を決める唯一の場所。** 以前は同じ知識が 4 系統に分かれて
 * いて、片方だけ直すと食い違った（`Dockerfile.dev` はアイコンとアウトラインでは Dockerfile
 * なのに、エディタだけ Plain Text だった）。読む側は次の 4 つ:
 *
 * | 用途 | 読む場所 |
 * |---|---|
 * | ハイライトと StatusBar の種別 | `lib/languages.ts` |
 * | アウトラインの抽出器の振り分け | `lib/outline/index.ts` |
 * | 定義ジャンプ（`vue` / `go` の分岐） | `lib/jumpTo/` |
 * | ファイルアイコンの補い | `lib/fileIcons.ts` |
 *
 * **CodeMirror を import しない。** アイコンやアウトラインから、種別を知りたいだけのために
 * 言語モードの束を読み込ませないため（`languages.ts` はこの表を読み、キー → モードの対応
 * だけを持つ）。
 */

/**
 * 種別のキー → StatusBar の表記。**この表がキーの正本**（#347）。
 *
 * ラベルをここに置いてあるので、`languages.ts` の `EXT_MAP` は
 * `Partial<Record<FileTypeKey, …>>` として型で縛れる。**モードだけ足してラベルを忘れると
 * コンパイルエラーになる**ので、「色は付くのに Plain Text」（#312 で直した食い違い）が
 * 型の届かないところに戻らない。
 *
 * ラベルがモードと違う名前になるのは構わない。`conf` → Nginx、`gitignore` → Git Ignore、
 * `justfile` → Just はどれも意図的で、**キーを間に挟んでいるから表現できる**。
 *
 * **ここにあってモードが無いキーは、色が付かないだけ**（アウトラインやアイコンだけが使う
 * 種別も置ける）。逆は上のとおり型で塞いである。
 */
export const FILE_TYPE_LABELS = {
  ts: 'TypeScript',
  tsx: 'TypeScript (JSX)',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript (JSX)',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  rs: 'Rust',
  go: 'Go',
  py: 'Python',
  rb: 'Ruby',
  pl: 'Perl',
  pm: 'Perl',
  // Raku（旧 Perl 6、#452）。`p6` / `pm6` / `pl6` / `pod6` は改名前の拡張子で、今も残っている。
  // **`.t` は入れない**（Perl 5 のテストと共有する拡張子で、中身を見ないと決まらない）。
  raku: 'Raku',
  rakumod: 'Raku',
  rakutest: 'Raku',
  rakudoc: 'Raku',
  p6: 'Raku',
  pm6: 'Raku',
  pl6: 'Raku',
  pod6: 'Raku',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  scala: 'Scala',
  swift: 'Swift',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  cc: 'C++',
  cxx: 'C++',
  hpp: 'C++',
  cs: 'C#',
  m: 'Objective-C',
  php: 'PHP',
  phtml: 'PHP',
  json: 'JSON',
  jsonc: 'JSON',
  jsonl: 'JSON Lines',
  ndjson: 'JSON Lines',
  md: 'Markdown',
  markdown: 'Markdown',
  rst: 'reStructuredText',
  // 色付けのモードは無いが、エディタにプレビューがある種別（#461）。ここに置くと StatusBar が
  // 種別を名乗り、ファイルタイプの一覧からも選べる（`languages.ts` の `PREVIEW_ONLY_KEYS`）。
  // **CSV と TSV はラベルを分ける**: 区切り文字が違うので、一覧でも別の項目にする。
  csv: 'CSV',
  tsv: 'TSV',
  mermaid: 'Mermaid',
  mmd: 'Mermaid',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  html: 'HTML',
  htm: 'HTML',
  vue: 'Vue',
  svg: 'SVG',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  // Ansible のテンプレート（#349）。`nginx.conf.j2` のように元の拡張子の後ろに付く。
  j2: 'Jinja2',
  // テンプレートエンジン（#409）。`.html.erb` / `.html.twig` は最後の拡張子で当たる。
  // `.blade.php` は最後が `php` なので `SUFFIX_KEYS` で先に拾う。
  erb: 'ERB',
  blade: 'Blade',
  twig: 'Twig',
  // `.tpl` は他のエンジンでも使う拡張子だが、PHP の Smarty がいちばん多い（#409 で選んだ）。
  tpl: 'Smarty',
  tx: 'Text::Xslate',
  sql: 'SQL',
  // SQL の方言（#358）。`.sql` の自動判定が既定で解決するのは `sql`（標準）のままで、
  // ここへ寄せるのは設定（`setSqlDialect`）か、StatusBar からの手動選択のとき。
  //
  // **この表はキーの正本であると同時に「引ける拡張子」の一覧でもある**（`keyFor` が
  // `isKnown` で引く）ので、足すと `foo.mysql` / `foo.pgsql` / `foo.sqlite` も自動判定に
  // 載る。前 2 つは SQL のソースの拡張子なので望ましい。**`.sqlite` だけはバイナリの
  // SQLite データベースの拡張子でもある**が、そちらは `fs_read_file` の NUL ガードが先に
  // 弾く（エディタに載らないので種別も出ない）。
  mysql: 'MySQL',
  pgsql: 'PostgreSQL',
  sqlite: 'SQLite',
  lua: 'Lua',
  // 証明を書く言語（#771 / #772）。AnTT は Rattle の契約と証明を書く言語。
  lean: 'Lean',
  rt: 'Rattle',
  antt: 'AnTT',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  ps1: 'PowerShell',
  psm1: 'PowerShell',
  dockerfile: 'Dockerfile',
  makefile: 'Makefile',
  // 分割した `rules.mk` / `config.mak`。**落とさないこと**: 判定を 1 つにまとめる前は
  // アウトラインの振り分けだけがこの 2 つを知っていた。
  mk: 'Makefile',
  mak: 'Makefile',
  justfile: 'Just',
  // shell のモードで色を付けているが、種別として「Shell」とは名乗らせない（あれは shell では
  // ない）。
  gitignore: 'Git Ignore',
  ini: 'INI',
  // iOS のビルド設定（`Debug.xcconfig`）。**XML ではなく `KEY = value`** なので INI 側に
  // 寄せる（#345）。
  xcconfig: 'INI',
  env: 'DotEnv',
  // #345。`svg` は `html()` のままにしてある（SVG は XML だが、実用上あちらで足りていて
  // 困っていないため）。**`.xcconfig` はここに入れない**: 中身は XML ではなく `KEY = value`
  // なので `ini` 側。
  xml: 'XML',
  xsd: 'XML',
  xsl: 'XML',
  xslt: 'XML',
  wsdl: 'XML',
  plist: 'XML',
  csproj: 'XML',
  diff: 'Diff',
  patch: 'Diff',
  conf: 'Nginx',
  proto: 'Protobuf',
} as const

export type FileTypeKey = keyof typeof FILE_TYPE_LABELS

/** プロトタイプ無しの索引（引くキーは利用者が書いた文字列。理由は `languages.ts` の `table`）。 */
const LABELS: Record<string, string> = Object.assign(Object.create(null), FILE_TYPE_LABELS)

function isKnown(key: string): key is FileTypeKey {
  return key in LABELS
}

/**
 * 拡張子としては引けないファイル名 → キー。
 *
 * **`Dockerfile` / `Makefile` / `.gitignore` / `justfile` はここに要らない。** 下の
 * `fileTypeKey` が取る拡張子は「最後のドットより後ろ」ではなく `split('.').pop()` なので、
 * ドットを持たない名前は名前そのものが、`.gitignore` は `gitignore` がそのままキーに当たる。
 * 書くと同じ知識が 2 つの表に載るだけになる。
 *
 * **`.bashrc` 系をここに置くのは、ラベルを「Shell」と名乗らせるため**（`bashrc` をキーに
 * すると専用のラベルが要る）。`.envrc` / `.profile` 系も同じ。
 *
 * **`*.lock` を拡張子で引かないこと**（#347）。`Cargo.lock` / `uv.lock` / `poetry.lock` は
 * TOML だが、`yarn.lock` / `Gemfile.lock` は別の形式なので、名前ごとに置く。
 */
const NAME_KEYS: Record<string, string> = Object.assign(Object.create(null), {
  '.bashrc': 'sh',
  '.zshrc': 'sh',
  '.envrc': 'sh',
  '.profile': 'sh',
  '.bash_profile': 'sh',
  '.zprofile': 'sh',
  '.zshenv': 'sh',
  '.editorconfig': 'ini',
  '.npmrc': 'ini',
  '.gitconfig': 'ini',
  // MySQL の設定（#349）。**拡張子 `cnf` をキーにしない**: `.cnf` は OpenSSL の設定など
  // 別形式にも使われるので、名前が分かっているものだけ拾う。
  'my.cnf': 'ini',
  'cargo.lock': 'toml',
  'uv.lock': 'toml',
  'poetry.lock': 'toml',
  gnumakefile: 'makefile',
})

/**
 * 後ろ 2 つのセグメント → キー（#409）。**最後の拡張子より先に引く。**
 *
 * `welcome.blade.php` は最後の拡張子が `php` なので、拡張子で引くと PHP になる。Blade の
 * ファイルは必ずこの形なので、拡張子の手前で拾う。
 */
const SUFFIX_KEYS: Record<string, string> = Object.assign(Object.create(null), {
  'blade.php': 'blade',
})

/**
 * 複合名（`Dockerfile.dev` / `.env.local`）のとき、**先頭のセグメントで引き直してよい名前**
 * （#348）。
 *
 * **全キーを先頭セグメントで引かないこと。** `go.mod` / `go.sum` は先頭が `go` なので Go と
 * してハイライトされ（今は拡張子 `mod` / `sum` が当たらず Plain Text）、`c` / `h` / `m` の
 * ような短いキーも同じ誤判定を起こす。**ファイル名として使われるキーに限る。**
 */
const COMPOUND_NAMES = new Set(['dockerfile', 'gnumakefile', 'makefile', 'justfile', 'env'])

/**
 * shebang のインタプリタ名 → キー（#312）。
 *
 * **既に扱えるものだけを載せる**（「軽さ最優先」）。`fish` や `awk` はモードを増やすことに
 * なるので入れない。
 */
const SHEBANG_KEYS: Record<string, string> = Object.assign(Object.create(null), {
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  dash: 'sh',
  ksh: 'sh',
  ash: 'sh',
  python: 'py',
  ruby: 'rb',
  perl: 'pl',
  // `perl6` は末尾の数字ごと載せる（落とすと `perl` に当たる。`shebangKey` が先に引く）。
  raku: 'raku',
  rakudo: 'raku',
  perl6: 'raku',
  php: 'php',
  lua: 'lua',
  node: 'js',
  nodejs: 'js',
  bun: 'js',
  deno: 'ts',
  pwsh: 'ps1',
  powershell: 'ps1',
})

/** 1 行目から読む最大文字数。minify された JS のように長い 1 行目を丸ごと走査しない。 */
const SHEBANG_MAX = 256

/**
 * 言語判定に渡す 1 行目を切り出す（#312）。
 *
 * **切る長さをこのファイルに置くのが要点。** 呼び出し側がリテラルで持つと、`SHEBANG_MAX` を
 * 広げても手前で切られていて効かない、という無言の不整合になる。`slice` を先にするのは、
 * 改行を持たない数 MB の 1 行に `split` を当てないため。
 */
export function firstLineOf(text: string): string {
  return text.slice(0, SHEBANG_MAX).split('\n', 1)[0]
}

/**
 * shebang からキーを引く（#312）。当たらなければ空文字。
 *
 * 規則は 2 つ。**先頭のパスの basename を取り、それが `env` なら続く最初の非オプション語を
 * 見る**（`#!/usr/bin/env -S deno run --allow-net` の `-S` もここで飛ぶ）。そして**末尾の
 * バージョンを落とす**（`python3` / `python3.11` → `python`）。**落とす前の名前を先に引く**
 * （#452）: `perl6` は数字までが名前で、落とすと Perl 5 に当たる。
 *
 * shebang のパスは常に POSIX なので、`paths.ts` の `basename`（`\` も切る）ではなく `/` だけで
 * 切る。行末の `\r`（CRLF）は `trim` が落とす。
 */
function shebangKey(firstLine: string): string {
  const line = firstLine.slice(0, SHEBANG_MAX)
  if (!line.startsWith('#!')) return ''
  const tokens = line.slice(2).trim().split(/\s+/)
  const interp = (token?: string) => token?.split('/').pop() ?? ''
  let i = 0
  let name = interp(tokens[i])
  if (name === 'env') {
    i++
    while (tokens[i]?.startsWith('-')) i++
    name = interp(tokens[i])
  }
  name = name.toLowerCase()
  return SHEBANG_KEYS[name] ?? SHEBANG_KEYS[name.replace(/[\d.]+$/, '')] ?? ''
}

/**
 * `.sql` を自動判定したときの方言（#358）。**`standard` が既定で、従来どおり。**
 *
 * **設定ストアを import しない**（`lib/shortcuts.ts` の `setShortcutPreset` と同じ形）。
 * このモジュールはアイコンとアウトラインからも読まれるので、ストアを読む向きにすると
 * 依存が逆流する。設定の側が `immediate: true` の watcher で流し込む。
 *
 * **ハイライトとラベルはキーを共有する**（#312）ので、ここを動かすと StatusBar の種別も
 * 一緒に `MySQL` などへ変わる。片方だけ変えない。
 */
export type SqlDialect = 'standard' | 'mysql' | 'pgsql' | 'sqlite'
let sqlDialect: SqlDialect = 'standard'

export function setSqlDialect(dialect: SqlDialect): void {
  sqlDialect = dialect
}

/**
 * `sql` に解決したものを、設定で選ばれた方言へ振り替える（#358）。
 *
 * **`sql` のときだけ動かす。** `foo.mysql` のように方言の拡張子で開いたものは、書き手が
 * 方言を名乗っているので設定で振り替えない。手動選択は `languageByKey` を直に引くので、
 * この関数を通らない（＝設定が `standard` でも方言を選べる）。
 */
function withSqlDialect(key: string): string {
  return key === 'sql' && sqlDialect !== 'standard' ? sqlDialect : key
}

/** 候補を `NAME_KEYS` 越しに正規化して、扱えるキーなら返す。 */
function keyFor(candidate: string): string {
  if (!candidate) return ''
  const mapped = NAME_KEYS[candidate] ?? candidate
  return isKnown(mapped) ? mapped : ''
}

/**
 * このファイルの種別のキー。当たらなければ空文字。
 *
 * **優先順は 名前 → 後ろ 2 セグメント → 拡張子 → 先頭セグメント → shebang。**
 *
 * - **名前**: `.bashrc` / `Cargo.lock` / `GNUmakefile` のように、拡張子では引けないもの
 * - **後ろ 2 セグメント**: `.blade.php` のように、最後の拡張子では別の種別になるもの（#409）
 * - **拡張子は `paths.ts` の `extension` ではなく `split('.').pop()` で取る。** あちらは
 *   「最後のドットより後ろ、ただし先頭のドットは除く」なので `.gitignore` も `Makefile` も
 *   空を返す。ここは**拡張子を持たない名前をそのままキーとして引きたい**ので、意図して
 *   別の取り方をしている
 * - **先頭セグメント**は複合名のため（#348）。`Dockerfile.dev` → `dockerfile`、
 *   `.env.local` → `env`。引いてよい名前は `COMPOUND_NAMES` に絞る
 * - **shebang は `firstLine` を渡したときだけ**（#312）。拡張子で決まるファイルの中身は
 *   読まない。アウトラインとアイコンは渡さないので、あちらは名前だけで決まる
 */
export function fileTypeKey(filename: string, firstLine = ''): string {
  const name = basename(filename).toLowerCase()
  const byName = keyFor(name)
  if (byName) return withSqlDialect(byName)

  const segments = name.split('.')
  const bySuffix = segments.length > 2 ? SUFFIX_KEYS[segments.slice(-2).join('.')] : undefined
  if (bySuffix) return bySuffix

  const byExt = keyFor(segments[segments.length - 1] ?? '')
  if (byExt) return withSqlDialect(byExt)

  // ドット始まりの名前は先頭が空文字になるので、そのときは 2 番目を見る。
  const head = segments[0] || segments[1] || ''
  if (COMPOUND_NAMES.has(head)) {
    const byHead = keyFor(head)
    if (byHead) return byHead
  }

  return shebangKey(firstLine)
}

/**
 * 本文から描くプレビューのうち、diff タブで変更前後を並べて比べられる種別（#524）と画像。
 * CSV・JSON は表や整形で、変更前後を並べるならテキストの差分のほうが読める。HTML と Vue は
 * 子 webview なので左右に 2 枚並べると重い。描き方は `lib/previewRender.ts`。
 */
export type PreviewKind = 'image' | 'markdown' | 'rst' | 'svg' | 'mermaid'

/**
 * 種別のキーから、本文のプレビューの種別。**エディタのプレビュー（StatusBar の上書きを
 * 含むキー）と diff タブのプレビュー比較が同じ表を引く**（別々に持つと、別名を片方にだけ
 * 足したときに「エディタでは描けるのに diff では比べられない」が起きる）。
 */
export function previewKindOfKey(key: string): Exclude<PreviewKind, 'image'> | null {
  switch (key) {
    case 'md':
    case 'markdown':
      return 'markdown'
    case 'rst':
      return 'rst'
    case 'svg':
      return 'svg'
    case 'mermaid':
    case 'mmd':
      return 'mermaid'
    default:
      return null
  }
}

/** パスから、diff タブで比べられるプレビューの種別。 */
export function previewKindOf(path: string): PreviewKind | null {
  return isImageFile(path) ? 'image' : previewKindOfKey(fileTypeKey(path))
}

/** キーの表示名。扱えないキーは `Plain Text`。 */
export function fileTypeLabel(key: string): string {
  return LABELS[key] ?? 'Plain Text'
}

/** StatusBar に出すファイル種別。 */
export function fileTypeLabelOf(filename: string, firstLine?: string): string {
  return fileTypeLabel(fileTypeKey(filename, firstLine))
}
