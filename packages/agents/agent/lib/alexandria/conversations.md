---
description: Reconstruct explicit replies, parents, forwards, neighboring turns and interjections when several discussions overlap.
---

Use `alexandria` with the original `question`. Each example below is one `lead`. Start from a source that bears on the missing fact. Open the original and read the surrounding conversation. Follow its reply parent and direct children first, then inspect neighboring turns from other speakers. Repeat around a second independent anchor if the first exchange is incomplete.

```json
[
  { "around": "1300000000000000001" },
  { "open": "1300000000000000002" },
  { "anchors": ["1300000000000000001", "1300000000000000002"] },
  { "channelOf": "1300000000000000001", "text": "confirmed", "sort": "new" }
]
```

A timestamp alone cannot tie two messages together. Follow reply IDs, references, speakers and topic continuity. Exclude an intervening reply to a different discussion. Check the source of forwarded material. Use archive-sql when a reply chain has branches.

For laughter, emoji, sarcasm or a short response such as “yes”, establish the antecedent and speaker. Describe observable wording, qualify any inferred sentiment, and avoid inferring group approval. Quote the proposal and response together if the response depends on it.
