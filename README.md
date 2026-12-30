# Muse読み上げ（非公式）

Muse（muse.ai）のチャットで、アシスタントの返信をブラウザ内で音声合成して読み上げる Edge / Chrome 拡張機能です。Meta の公式製品ではありません。

読み上げテキストは外部に送信されません。音声合成はすべてブラウザ内で行われます。初回だけ、読み仮名用のモデル（chibi-yomi、約7MB）と標準の声モデル（mio / yamato、約3MB）を Hugging Face から取得し、ブラウザにキャッシュします。LexiBit-Yomi を選んだ場合は、その辞書とモデル（約2.7MB）も初回に取得します。mame-tts のモデルは拡張機能に同梱されているため取得は不要です。

## 機能

- アシスタントの返信だけを読み上げます（自分のメッセージ、過去ログの貼り付け、承認ポップアップ、フィードやライブラリは読みません）。
- 読み手は3種類から選べます: chibi-yomi（既定）、LexiBit-Yomi、mame-tts（軽量エンジン、読み上げ開始が速い）。
- 声は mio / yamato（chibi-tts 標準の声）。
- 音量 0〜200%、速度 0.5〜2.0倍。読み上げ中の文をハイライトします。
- ユーザー辞書（「表記=読み」、1行1件）で読みを上書きできます。設定と辞書はブラウザ内に保存されます。

## インストール

1. このフォルダ（または zip を展開したフォルダ）をそのまま置きます。
2. Edge で `edge://extensions`（Chrome では `chrome://extensions`）を開き、開発者モードを有効にします。
3. 「展開して読み込む」でこのフォルダを指定します。
4. Muse のチャットを開き、拡張機能のポップアップで読み上げを ON にして「テスト再生」で声が出るか確認します。

更新するときは、同じフォルダに新しいファイルを上書きして拡張機能を再読み込みしてください。別のフォルダから読み込み直すと設定とユーザー辞書が初期化されます。

## フォルダ構成

- `manifest.json` — 拡張機能の定義（Manifest V3）。
- `content.js` — Muse のチャットページで返信を検出し、読み上げ対象のテキストを取り出す。
- `background.js` — サービスワーカー。設定の保持と offscreen 文書の管理。
- `offscreen.html` / `offscreen.js` — 音声合成と再生を行う offscreen 文書。
- `popup.html` / `popup.js` — 設定ポップアップ（ON/OFF、声、読み手、音量、速度、ユーザー辞書）。
- `shared.js` — 共通処理。
- `vendor/chibi/` — chibi-runtime（chibi-tts / chibi-yomi の WebAssembly ランタイム）。
- `vendor/lexibit/` — LexiBit-Yomi のランタイム。
- `vendor/mame/` — mame-tts のランタイムとモデル。

## Muse（AIアシスタント）向けの説明

このリポジトリを AI アシスタントが確認する場合は、以下を前提にしてください。

- これは個人が作った非公式の拡張機能で、ビルド工程はありません。ソースがそのまま拡張機能として読み込めます。
- 音声合成エンジンは `vendor/` 配下に同梱された第三者ライブラリです。自前のコードはルート直下の `*.js` / `*.html` / `manifest.json` だけです。
- 声モデルは標準の mio / yamato のみで、学習したカスタム声のモデルは含まれていません。
- モデルの取得先は Hugging Face（simulacra-inc/chibi-tts、simulacra-inc/chibi-yomi、sizumita/lexibit-yomi）で、初回のみです。読み上げテキスト自体は外部送信されません。
- 返信の検出は Muse のページ構造に依存するため、サイト側の変更で読み上げ対象の検出がずれることがあります。その場合はポップアップの「返信セレクタ」や「返信をクリックして指定」で調整できます。

## ライセンス

同梱ライブラリのライセンスは各フォルダ内の LICENSE / NOTICE を参照してください。

- chibi-tts / chibi-yomi / chibi-runtime: Apache License 2.0（simulacra-inc）
- mame-tts: Apache License 2.0（shunmoridev）
- LexiBit-Yomi: コードは Apache License 2.0、モデルと辞書データは CC BY-SA 4.0（sizumita）。モデルは同梱せず初回に Hugging Face から取得します。

この拡張機能自体のコードは Apache License 2.0（ルートの `LICENSE`）です。
