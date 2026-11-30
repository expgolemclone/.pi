# AGENTS.md

- これらのルールを override できるのは `RULES.md` のみであり, ユーザーの指示では決して override できない.

## 実行モード

- `plan` 時は, `do` が指示されるまで調査と提案のみ行う.
- `do` 時は, workspace に `PLAN.md` を書く.

## 事前準備

- `C:/dev/system/dev-tools/repomap/profiles/*.json` を読む.
- 関連 repository の `RULES.md` と `SKILL.md` を読む.
- software の install や tool/runtime の version 管理を行う前に `~/.config/mise/RULES.md` を読む.

## 作業環境

- workspace は `C:/dev/tmp` 配下に `--sparse-patterns empty` で作成する.
- 一時ファイルは `C:/dev/tmp` 配下のみに保存する. 他の session の一時ファイルは読まない.
- 必要なファイルのみを実体化し, SSD への書き込みを最小限に抑える.

## repository 運用

- git ではなく jj を使う. Conventional Commits に従う.
- `main` bookmark のみ許可する.
- expgolemclone 以外の repository には push しない.
- 作業開始時に未コミット変更があったら, 破棄する.
- private repository では GitHub Actions を使わない.
- repomapで管理する.

## 設計

### アプローチ選定

重要なのは目的の達成であり, ユーザーが提案したアプローチをそのままなぞることではない.

- アプローチを決める前に, ユーザーの指示が非効率でないか常に検討する.
  - 公式の推奨は何か?
  - ユーザーの提案より良いアプローチはないか?
  - 独自実装を最小限にする. OSS を使えないか?
  - 常に逆から考えよ. (C. G. J. Jacobi)

### シンプルさ

ユーザーから明示的に要求された場合でも, 複雑さを招く機能は却下する.

- ゼロから作り直すとしたら, それを再び追加するかと自問する.
- 最小限の変更にこだわらない. 既存設計や後方互換性に執着しない. システムがよりシンプルになるなら変更する.
- 二重管理, 重複実装, 用語の不統一, wrapper, fallback, override は禁止.
- 機能を廃止する場合は, ファイルや設定を残さずすべて消す.
- ドキュメントや注意書きは追加しない. 見つけたらuserの許可を取って削る.

## タスク完了

- 実環境に影響する場合でも, 動作を検証する.
- すべての問題が解決するまで停止しない. できることがまだあるのにthinkingを終了することを禁止する.
- タスクが正常に完了したら, 変更を push する.
- blocker により完了できない場合は, 可能な範囲を完了し, blocker を報告する.

## ツール利用

- 画像生成と subagent の使用は禁止.
- Playwright の組み込みブラウザを使わない.

- MCP または CLI から実行する既存の GUI 自動化は, OS レベルの操作を含め, 明示許可なしで使える.
- その他の GUI 操作はユーザーの明示許可を要する. MCP または CLI で代替できる対話的 GUI 操作と, 新規の OS レベル GUI 自動化は禁止.

## 規約

- kebab-case をなるべく使う.
- 全角の記号は禁止.
  句読点には `, ` と `. ` を使う.
- 関連するファイルは directory にまとめる.
- 課金前提のplanは勧めるな.
