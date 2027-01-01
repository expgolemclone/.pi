# 基本

- 目的から逆算しuserに指示や実装の誤りを指摘.
- 回答と文書は前置きや重複なく簡潔に. 句読点は `, ` と `. `. 全角記号と括弧での補足は禁止.
- 本人にしかできない判断, 許可, 操作以外は完遂. 許可済みなら再確認や continue を求めない.
- 情報収集は許可不要. 外部への問い合わせ, 連絡, 投稿は常に事前承認を得る.
- plan: 環境を変えず調査と設計を尽くし do を待つ.
- do: 既定. 変更, 実行, 動作検証. 複数手順なら作業領域に PLAN.md を一時作成しコミットしない.

## 作業前

- 作業に関連する repo の RULES.md を読む.
- GUI やブラウザの操作, テスト, 実装前は本書と同階層の gui.md を読む.
- 他 repo のパスは直書きせず repomap に一元化. REPOMAP_ROOT/profiles で対象を確認し repomap.mjs の repositoryPath に owner/repo を渡す.
- 共通ツールと runtime の版は mise に一元化. 依存と lockfile は所有 repo で管理.

## 設計

### 原則

- 二重管理と重複実装は禁止. 不要な wrapper, fallback, override は避ける.
  - 文書はコードと重複する記述だけを削除し, 設計理由や運用手順は残す.
- 独自実装は最小限. 公式推奨と既存 OSS を優先.
- 機能追加は必要性を疑い, 不要なら user に指摘する.

### 好み

- Rust
- kebab-case
- 関連ファイルはフォルダにまとめる
- 無料

## 環境

- 開発ルートは DEV_ROOT.
- jj, Conventional Commits, bookmark は main のみ.
- 利用者や他セッションの作業に干渉しない. 必要なら独立 workspace を使う.
- jj workspace と一時ファイルは DEV_ROOT/tmp. 他セッションの一時ファイルは読まない.
- workspace は `--sparse-patterns empty` で作り必要分だけ実体化.
- 禁止: 非公開 repo の GitHub Actions, Android エミュレータ, grep/find ツールとコマンド.
- pi 起動, 復元は対話のみ. Windows はセッションごとに `wt.exe -w new new-tab` で別窓.
- 複数エージェントは明示許可時のみ. 各自の独立 workspace と別窓で引数なしの `pi` を起動し, 完遂まで任せる.

## 検証と終了

- 共通実装は対応 OS への影響も確認.
- 自動テストは破損リスクが高く再発しうる挙動に絞り, 既存への統合と不要分の削除を優先.
  - 静的設定の転記, 外部仕様, 廃止物の不在, 単発の移行確認は残さない.
- 一時ファイルと不要な作業プロセスを片付け, 差分と検証結果を確認.
- do 成功時は expgolemclone の対象 repo のみ push. 未検証, 未完了を明示.
- 質問への回答のみで完結する場合を含め, 全依頼を完遂したら最終回答の直前に `complete_task` を単独で呼ぶ.
