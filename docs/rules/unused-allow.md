# unused-allow

Level: warning.

A samesight-allow comment that allows nothing.

## What it catches

A comment in the sync config accepts the findings of the rules it names, with the reason they are accepted:

```yaml
# samesight-allow: <rule>[:<name>][, <rule>[:<name>]] -- <reason>
```

It covers the YAML node after it, at that node's indentation: one query; above a stream or bucket name, all of its queries; above `streams:` or `bucket_definitions:`, all of them. At the end of a line it covers what starts on that line; before the file's first key, the whole file. The name, when given, matches as `--allow <rule>:<name>` does: a stream, bucket, table, policy or column the finding is about.

A comment that accepts nothing is reported, so none sits in the file looking like a decision that still holds:

- it has no reason after `--`;
- it names no rule, or a rule that does not exist (a misspelt rule would otherwise allow nothing and look like it worked);
- it names `unused-allow` itself;
- it is indented deeper than the line after it (so it may be meant for the lines above), unless the line before it opens the block the next line is in (a key ending in `:`, with a list at its own indentation after it), or nothing follows it;
- there is no finding of its rule where it stands: the query was fixed, the finding moved, or the comment sits above the wrong line. A comment naming several rules is reported for each that matches nothing.

With no migrations read, `rls-off` and `rls-open` do not run and `personal-columns` sees only the columns queries list, so a comment naming one of them is not reported then.

## Example

A stream that was once shared with every user, since tied to its owner, with the old comment left above it:

<!-- example:unused-allow -->
`sync-config.yaml`:

```yaml
config:
  edition: 3

streams:
  carts:
    auto_subscribe: true
    # samesight-allow: unscoped-query -- carts were shared while checkout was in beta
    query: SELECT * FROM carts WHERE owner_id = auth.user_id()
```
<!-- /example -->

## What lint prints

<!-- rule-lint:unused-allow -->
```console
$ npx samesight lint sync-config.yaml
sync-config.yaml:7  warning  this samesight-allow comment allows nothing: there is no unscoped-query finding on line 8 for it to allow  (unused-allow)
1 warning
```
<!-- /rule-lint -->

## The fix

Delete the comment, or move it next to the query it is about. When a finding it was meant for still shows elsewhere, that is where it goes:

```yaml
streams:
  carts:
    auto_subscribe: true
    query: SELECT * FROM carts WHERE owner_id = auth.user_id()
```

## What audit does

Nothing: audit reads no comments. It tests the rows each device receives whatever lint accepts.

## Accepting it

A comment cannot accept this rule; fix the comment instead. For a file you cannot edit, `--allow unused-allow` accepts every finding of the rule, and `--no-allow-comments` makes lint ignore the comments altogether:

```bash
npx samesight lint sync-config.yaml --no-allow-comments
```

See [lint](../cli.md#lint).
