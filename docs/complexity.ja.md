# コードの複雑さ

[English](complexity.md) | 日本語

> この文書は [英語版](complexity.md) の翻訳です。内容が食い違う場合は英語版に従います。

関数ごとの複雑さを [cccc](https://github.com/moznion/cccc) で測り、上限を超えたら CI (`pnpm lint`) を落とす。上限は [cccc.toml](../cccc.toml) に置いている。

| 指標                               | 上限 | 何を数えるか                                                          |
| ---------------------------------- | ---- | --------------------------------------------------------------------- |
| Cognitive Complexity (SonarSource) | 15   | 分岐・ループ・`catch`・論理演算子の連なり。ネストが深いほど重く数える |
| Cyclomatic Complexity (McCabe)     | 15   | 関数を通る独立な経路の数。`??` や `?.` も分岐として数える             |

対象は `apps` `packages` `e2e` `scripts` の TypeScript / JavaScript で、テストも含む。生成コード (`**/gen/**`) と `.gitignore` に載っているもの (ビルド成果物など) は除く。

## 手元で測る

cccc は mise で入る (`mise install`)。

```sh
pnpm complexity                                    # 上限を超えた関数があれば失敗する
cccc apps packages --table --top-cognitive 20      # 複雑な順に見る
cccc packages/core/src/executions --table --min 10 # 10 以上の関数だけ、ファイルごとに見る
```

## 上限を超えたら

- 関数を分ける。まとまった処理 (1 件分の処理、DB への書き込み、値の組み立てなど) を名前の付いた関数にすると、たいてい両方の指標が下がる。
- ネストを浅くする。早期 return を使い、入れ子のループは `flatMap` などで平らにする。
- `?.` と `??` が並んで Cyclomatic が上がるときは、途中のオブジェクトを変数に取り出す。

上限を緩めたり、ファイルを `exclude` に足したりして逃げない。どうしても分けられない関数があるときは、その理由と一緒に PR で上限の変更を相談する。
