---
description: Use bounded PostgreSQL, TIN and embedding joins for speaker, thread, calendar or exact field associations.
---

Use `alexandria` with `sql` when one precise join can replace several searches. Send one SELECT or nonrecursive SELECT CTE. Up to 40 rows fit a page. Keep IDs exact. Start small and narrow large responses.

- messages(id, channel_id, sent_at, author_id, username, display_name, body, edited_at, reply_to, forwarded_from, mentions bigint[])
- channels(id, name, parent_id)
- passages(message_id, kind, field_path, body)
- nearest(message_id, kind, field_path, distance) only with semantic text. The backend binds the vector.

Use the examples as independent calls. Replace sample values with observed ones.

```json
[
  {
    "sql": "SELECT id,sent_at,username,body FROM messages WHERE body ==> 'workshop' ORDER BY tin.score(ctid) DESC LIMIT 8"
  },
  {
    "sql": "SELECT m.id,m.sent_at,m.author_id,m.body FROM messages s JOIN messages m ON m.id=s.reply_to OR m.reply_to=s.id OR m.forwarded_from=s.id WHERE s.id=1300000000000000001 ORDER BY m.sent_at LIMIT 12"
  },
  {
    "sql": "SELECT message_id,kind,field_path,body FROM passages WHERE body ==> 'invoice' ORDER BY tin.score(ctid) DESC LIMIT 6"
  },
  {
    "sql": "SELECT m.id,m.sent_at,m.username,m.body FROM nearest n JOIN messages m ON m.id=n.message_id WHERE n.kind IN ('body','title') ORDER BY n.distance LIMIT 8",
    "semantic": "confirming a room booking"
  },
  {
    "sql": "SELECT m.id,m.sent_at,m.body FROM messages m WHERE m.sent_at AT TIME ZONE 'America/Indiana/Indianapolis' >= timestamp '2026-01-01' AND m.sent_at AT TIME ZONE 'America/Indiana/Indianapolis' < timestamp '2026-02-01' AND m.body ~* 'edition [0-9]+' ORDER BY m.sent_at LIMIT 12"
  }
]
```

For semantic OCR hits join passages on message_id, kind and field_path. Keep id or message_id and the full original body together to receive a verified source URL. Treat counts, computed aliases and aggregated labels as leads. Verify attribution and surrounding context with an `alexandria` open lead before citing. On timeout, reduce the scope or switch to a lexical lead.
