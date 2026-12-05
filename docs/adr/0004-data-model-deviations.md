# 0004: Where the schema differs from the architecture document

Status: accepted

The tables and key fields follow the document's "Core tables" list. The differences:

| Document | Built | Why |
|---|---|---|
| `roles` table | `user_role` enum on `users`; permission matrix in `@hub/core` | The five roles are fixed in v1. A table adds joins and a UI nobody asked for. Add it when tenants need custom roles. |
| "every table carries tenant_id" | `tenants` has none | It is the tenant; it is scoped by its own id. |
| `content_items.status` (values not listed) | processing, in_review, published, rejected, unpublished, taken_down | Maps to the pipeline stages. |
| `connectors`: budget, rate limit | `daily_budget_cents`, `monthly_budget_cents`, `rate_limit_per_minute` | Daily and monthly caps are both in the router section. |
| `connectors` | plus `owner_user_id`, `terms_checked_at` | "Each connector has an owner who rechecks its terms each quarter." |
| `authors` | plus `blocked` | A takedown must block re-collection. |
| `content_items` | plus `raw_key`, `refreshed_at` | Replay point in object storage; retention timers. |
| `audit_log` | plus `entity_id`, `ip` | Needed to find the history of one record. |
| `takedown_requests` | plus `due_at`, target ids, `handled_by` | The 72-hour deadline must be queryable. |
| `enrichments.embedding` | `vector(1024)` | Placeholder width. The Claude API has no embeddings endpoint, so M4 must choose an embedding provider and may change this while the column is still empty. |

Added indexes and unique keys that make "running the same job twice creates no
duplicates" a database guarantee: `(tenant_id, source, external_id)` on `content_items`,
`content_sources` and `reviews`; `(target_id, connector_id)` on `cursors`.
