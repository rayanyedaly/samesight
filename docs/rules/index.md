# Lint rules

`samesight lint` reads a PowerSync sync config, and the project's SQL migrations when it has them, and reports these patterns. Each rule's page shows an example, what lint prints on it, the fix, and what `samesight-verify audit` does with it.

| Rule | Level | What it catches |
| --- | --- | --- |
| [`unscoped-query`](unscoped-query.md) | error, or warning | Rows every user receives, because nothing ties them to who is asking. |
| [`client-scoped`](client-scoped.md) | error, or warning | Rows picked by what the client sends, with nothing tying them to who is asking. |
| [`user-metadata`](user-metadata.md) | error | Access decided by the token's `user_metadata`, which every user can set on themselves. |
| [`unreadable-query`](unreadable-query.md) | warning | A query `samesight-verify audit` cannot attribute to one table, so it cannot check it. |
| [`not-auto-subscribed`](not-auto-subscribed.md) | info | A stream devices get only when the app subscribes, which audit does not test. |
| [`rls-off`](rls-off.md) | warning | A synced table whose migrations never enable row level security. |
| [`rls-open`](rls-open.md) | warning | A policy on a synced table that lets any client or any signed-in user through. |
| [`personal-columns`](personal-columns.md) | warning, or note | A column that likely holds personal data, sent to users other than the row's owner. |
| [`unused-allow`](unused-allow.md) | warning | A `samesight-allow` comment that allows nothing. |

An error fails the run (exit code 1). Warnings and notes do not, but each warning needs a decision: fix it, or accept it. `rls-off` and `rls-open` run only when lint has migrations to read, from `supabase/migrations` or the directory `--migrations` names.

A finding that is deliberate, such as a table public by design, is best accepted next to its query, with why:

```yaml
streams:
  # samesight-allow: unscoped-query -- the catalogue is public
  products:
    query: SELECT * FROM products
```

The comment covers the YAML node after it (one query; above a stream or bucket name, all of its queries; above `streams:` or `bucket_definitions:`, all of them), or what starts on its own line when it ends one, or the whole file before the first key. `samesight-allow: <rule>:<name>` narrows it to findings about one stream, bucket, table, policy or column. A comment with no reason, a rule that does not exist, indented deeper than the line after it (not when the line before it opens the block the next line is in (a key ending in `:`, with a list at its own indentation after it)), or with no such finding where it stands allows nothing and is reported as [`unused-allow`](unused-allow.md), as is each rule in a comment that matches nothing there. `--allow <rule>:<name>` and `--allow <rule>` accept findings from the command line instead, and `--no-allow-comments` makes lint ignore the comments. Allowed findings are counted in the output, never dropped silently, and a misspelt rule name in `--allow` is an error. See [lint](../cli.md#lint) for every option.

Lint proves nothing about what reaches a device: it flags known mistakes in seconds. [`samesight-verify audit`](../verify.md#audit-mode) tests the rows.
