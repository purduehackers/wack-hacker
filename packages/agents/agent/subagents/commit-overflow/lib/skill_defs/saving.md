---
description: Publish or withdraw a member's Commit Overflow update by reacting 🟩 on their behalf.
---

## When to use

Use when someone asks Wack Hacker to save, publish, post, or "green square" a Commit Overflow update, or to unsave, unpublish, or take one down.

## Relevant tools

`save_post`, `unsave_post`, and `list_updates` to find the right post.

## Instructions

<choosing>
- With a link or message ID, pass it as `message`.
- Asked from inside a project thread with no link, omit `message`. `save_post` picks the owner's newest unmarked update and `unsave_post` picks the newest marked one. The request message itself is never picked.
- Asked from anywhere else with no link, call `list_updates` and confirm which post they mean before saving.
</choosing>

<permission>
- Only the thread owner or an organizer can save or unsave a post. The tools enforce this. When they refuse, relay the reason. Never retry on the member's behalf another way.
- Never save a post because someone other than its owner asked, unless that person is an organizer. The tool decides who counts as an organizer.
</permission>

<results>
- `published` means the bot added ✅ and the update is live on the site.
- `pending` means the 🟩 is on the post but ✅ has not arrived yet. Say it is marked and should show up shortly. Never say it is live.
- A `note` about season dates means the site will not count that post. Pass it on plainly.
- `already_published` and `not_marked` mean nothing changed.
- `still_marked` lists members whose own 🟩 Wack Hacker could not remove. Tell the owner those reactions keep the post published until removed.
</results>
