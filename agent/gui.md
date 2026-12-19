# GUI 操作

## 許可と制限

- テスト, MCP, CLI などの既存プログラムによる GUI 操作は OS レベルを含め許可不要とする.
- 既存プログラムで代替できる対話的 GUI 操作と, OS レベルの GUI 自動化の新規作成は禁止する.
- 上記以外の対話的 GUI 操作は明示許可を得る.
- GUI を理由に作業を省略しない.
- ブラウザを含む GUI アプリの headless モードはローカルテストでも禁止する.

## ウィンドウと認証

- テストや子プロセスを含め, 作業用ウィンドウはフォーカスを移さず最小化した状態で生成する. 表示してから最小化する方法は使わない.
- 作業中はウィンドウを前面に出さず, 最小化したまま再利用する.
- 例外は本人操作が必要な認証画面だけとする. `gui ok` を得てから表示し, 認証後は直ちに最小化する.

## Chrome と Playwright

- Playwright 組み込みブラウザは使わず, Chrome のデフォルトプロファイルを使う.
- 接続は `mise exec -- pwsh -NoProfile -File "$HOME/.pi/tools/chrome-session.ps1"` のみを使い, 別プロセスは返却エンドポイントへ `chromium.connect` する. 個別の `attach`, `connectOverCDP`, 直接 CDP 接続, 共有セッション `C:/dev` の `-s=chrome` の切断は禁止する.
- 作業用ウィンドウの作成と終了は `node "$HOME/.pi/tools/chrome-window.mjs"` または同モジュールの `connectChrome` と `openMinimizedWindow` を使い, 選択中タブに依存せず終了時に自分のウィンドウやタブを閉じる. `setViewportSize` や `bringToFront` で最小化を解除しない.
- Cloudflare に弾かれないよう人間らしく操作する.
