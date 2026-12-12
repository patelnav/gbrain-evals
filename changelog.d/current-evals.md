### Check contextual retrieval before comparing synopsis models

- Run `bun run eval:contextual-synopsis:offline` to score all 93 inbox questions without provider keys.
  The [evaluator guide](docs/contextual-retrieval-evaluator.md) explains the conflict counts and paired intervals.
- The fork checks that hybrid search ran as configured and that every chunk received the requested embedding.
  It records the gbrain build and leaves unmeasured differences blank in local receipts.
- Retrieval report validation accepts a local output folder reached through a symbolic link and still rejects reports outside that folder.
