---
description: Connect changing display names, Discord account IDs, introductions, native mentions, authors and responsibilities.
---

Use `alexandria` with the original `question`. Each example below is one `lead`. Start with a name fragment, then open candidate originals to get stable account IDs. Compare usernames, historic display names, self-introductions and explicit name-tag pairs. A shared name needs an independent disambiguator. A quoted introduction can identify someone other than the sender.

```json
[
  { "authorName": "Casey", "text": "joining" },
  { "open": "1300000000000000001" },
  { "anchors": ["1300000000000000001"], "text": "project lead" },
  { "authorOf": "1300000000000000001", "text": "handoff" },
  { "mentions": "1300000000000000010", "sort": "new" },
  { "author": "1300000000000000010", "kind": "body", "sort": "old" }
]
```

authorOf takes a **message** ID. author and mentions take **account** IDs. Alternate each cited author's own language with other people's native mentions and independent text searches. Follow one author at a time. Search for their older alias if names changed. Match the full name before using a first name.

For a role history collect appointment, work performed, transition and latest confirmation separately. A tag, a recommendation or answering a question alone cannot establish responsibility. Use timelines to bound each claim. Report competing identities when ambiguity remains.
