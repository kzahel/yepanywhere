# 43 client files import each other in a circle through types

`pnpm cycles:report` counts 70 client files in type-only import cycles, 43 of
them in one group around `api/client.ts`. See the
[import cycle report](../topics/import-cycle-report.md). Runtime imports have
no cycles, so nothing misbehaves.

Search results, in order, each assuming the ones before it. None has been
judged for whether it makes sense:

| Declare elsewhere | Now in | Largest group after |
|---|---|---|
| `InboxItem`, `InboxResponse`, `GlobalSessionItem`, `DeferredQueueMessage` and 3 more | `api/client.ts` | 14 |
| `ClientSummarySourceKey` | `lib/clientSummaryStore.ts` | 8 |
| `StoredSession`, `RelaySocketFactory` | `lib/connection/SecureConnection.ts` | 5 |

Most of these are plain response shapes, so a module of API types beside
`api/client.ts` looks cheap. It was left for a review of the whole package
because where those types belong affects many importers.

Found 2026-12-24 while adding the import cycle report.
