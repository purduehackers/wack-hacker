---
description: Check firsts, last occurrences, current practice, recurring series and date-bounded lists across announcements and corrections.
---

Use `alexandria` with the original `question`. Each example below is one `lead`. Order by oldest for origins and newest for current status. Search the main channel and alternate names, then compare the two ends. Work from explicit event dates in posts as well as posting dates. An announcement can describe a different month.

```json
[
  { "channelName": "workshop", "sort": "old" },
  { "all": ["workshop"], "any": ["January", "Jan 12"], "sort": "old" },
  { "text": "workshop", "since": "2026-01-01", "until": "2026-02-02", "sort": "new" },
  { "authorOf": "1300000000000000001", "text": "rescheduled", "sort": "new" }
]
```

since is inclusive and until exclusive at UTC midnight. Widen the edges for local dates in America/Indiana/Indianapolis, then verify the exact window. Search announcements before and recaps after the interval. For a recurring series, learn vocabulary from at least three distinct posts outside the target month. Test a phrase repeated by two separate messages, including one that names the topic. Search it inside the month alongside seasonal names and overlapping date ranges. Inspect OCR for calendars.

For a list, deduplicate by actual occurrence. Check cancellations, changes and missing intervals. Use archive-sql for precise local boundaries. Treat the oldest hit as the earliest found unless explicit evidence proves a first. Give the last confirmed date for current practice.
