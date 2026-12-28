---
description: Find missing evidence in OCR, embed fields, forwarded text and sibling attachments when the message itself is sparse.
---

Use `alexandria` with the original `question`. Each example below is one `lead`. Inspect the full parent of an image-only post, a short caption or a reply pointing to a screenshot. A body hit does not mean its attachment text has been read. Check the exact kind and field path, then related sibling fields on the same parent.

```json
[
  { "kind": "ocr", "text": "reservation" },
  { "kind": "embed", "all": ["reservation"] },
  { "kind": "forwarded_snapshot", "any": ["confirmed", "receipt"] },
  { "open": "1300000000000000001", "kind": "ocr" },
  { "open": "1300000000000000001", "kind": "ocr", "path": "attachments[0]" },
  { "around": "1300000000000000001" }
]
```

Use only an observed path. Prioritize repeated phrases that overlap the question, dates, amounts and identifiers. Search fragments to tolerate recognition errors. Distinguish the uploader from the sender inside a screenshot. Corroborate critical digits against authored text or another independent record.

Cite the parent message and identify the field as OCR, an embed or a forward. Never claim to have inspected an image from OCR alone. If visual details matter or text is missing, state that limitation. Do not expose signed attachment URLs.
