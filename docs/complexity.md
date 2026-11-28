# Code complexity

English | [日本語](complexity.ja.md)

We measure per-function complexity with [cccc](https://github.com/moznion/cccc), and CI (`pnpm lint`) fails when a function exceeds the limits. The limits are in [cccc.toml](../cccc.toml).

| Metric | Limit | What it counts |
| ------ | ----- | -------------- |
| Cognitive Complexity (SonarSource) | 15 | Branches, loops, `catch`, and sequences of logical operators. Deeper nesting counts more |
| Cyclomatic Complexity (McCabe) | 15 | The number of independent paths through a function. `??` and `?.` also count as branches |

It covers TypeScript / JavaScript in `apps` `packages` `e2e` `scripts`, including tests. Generated code (`**/gen/**`) and anything listed in `.gitignore` (build output, etc.) are excluded.

## Measuring locally

mise installs cccc (`mise install`).

```sh
pnpm complexity                                    # fails if any function exceeds the limits
cccc apps packages --table --top-cognitive 20      # view in order of complexity
cccc packages/core/src/executions --table --min 10 # view only functions at 10 or above, per file
```

## When a function exceeds the limits

- Split the function. Turning a cohesive piece of work (handling one item, writing to the DB, building a value, etc.) into a named function usually lowers both metrics.
- Reduce nesting. Use early returns, and flatten nested loops with `flatMap` and the like.
- When a chain of `?.` and `??` raises Cyclomatic, extract the intermediate object into a variable.

Do not work around it by loosening the limits or adding files to `exclude`. If a function truly cannot be split, propose the limit change in a PR along with the reason.
