# GUI

- GUI を理由に作業を省かない. 既存プログラムは OS 操作も許可不要. 対話操作は既存手段で代替できず明示許可がある時のみ.
- 禁止: OS レベルの GUI 自動化の新規作成, DPAPI 直接利用, Chrome の `hidden: true`. ブラウザを含む GUI の headless 実行はローカルテストでも禁止.
- テストや子プロセスもフォーカスを移さず最小化状態で窓を作り, 最小化のまま再利用.
- 対話用 pi の起動と復元は Windows Terminal の前面表示とフォーカス移動に確認不要.
- ほかは下記 Chrome 手順を除き本人操作が要る認証画面だけ `gui ok` 後に表示し, 認証後すぐ最小化.

## Chrome ログイン

1. ログイン済みなら再利用. 未ログインなら最小化のまま手入力前にログイン欄をクリックし Google パスワード マネージャーで対象候補を選ぶ.
2. 候補がなければ別の最小化窓で `chrome://password-manager/passwords?q=対象ドメイン` の保存有無だけ確認. 保存済みならログイン画面を開き直し ID とパスワード両欄で再試行.
3. 候補でログインできない時や追加認証時は `gui ok` を待たず対象窓だけ表示し, 本人に必要な操作だけ頼む.
4. 成功後は Google アカウントに未保存のパスワードを保存し変更分を更新. 本人操作は手順 3 に従う. 完了確認後すぐ最小化し再開.

パスワードは表示, 取得, 記録しない. 自動入力失敗やメール履歴の有無だけで登録, 再設定しない.

## Playwright

- 内蔵ブラウザでなく Chrome 既定プロファイルを使う. Linux も同じ接続経路と非干渉が条件.
- 接続は `mise exec -- pwsh -NoProfile -File "$HOME/.pi/tools/chrome-session.ps1"` のみ. 別プロセスは返却先に `chromium.connect`. 個別の `attach`, `connectOverCDP`, CDP 直結, 共有 `DEV_ROOT` の `-s=chrome` 切断は禁止.
- 窓の作成と終了は `node "$HOME/.pi/tools/chrome-window.mjs"` または同モジュールの `connectChrome` と `openMinimizedWindow`. 選択タブに依存せず, 終了時に自分の窓とタブを閉じる. `setViewportSize` や `bringToFront` で最小化を解除しない.
