---
description: Recover vocabulary, project aliases and cross-channel associations from the strongest original messages.
---

Use `alexandria` with the original `question`. Each example below is one `lead`. Start with the full question for keyword, image text, vector and conversation candidates. Keep the same question across calls. The JSON below shows successive lead objects.

1. Open two independent leads from the best results. Use their message IDs as anchors to follow identities, nearby conversations and repeated vocabulary. Prefer two strong messages over eight weak ones. Count repeated forwards as one source.
2. Pair one distinctive original term with a newly observed phrase or nickname. Alternate the leading channel and a second channel with independent hits. Search across channels before concluding a topic stayed in one place.
3. If exact terms miss, try a shorter phrase, a spelling variant or the wording used in the replies. Return to the first strict match once the connecting clue is known. Preserve it even if later results rank higher.

```json
[
  { "anchors": ["1300000000000000001", "1300000000000000002"] },
  { "channelOf": "1300000000000000001", "text": "workshop jig" },
  { "all": ["jig"], "any": ["fixture", "template"] },
  { "text": "fixture alignment" }
]
```

Use `alexandria` with `action` set to `related` and a source ID as `question` to find paraphrases. Use lexical for cheap keyword retries or discover for term suggestions. Open the source before treating a newly observed association as evidence. Follow people or conversations when the wording disappears.
