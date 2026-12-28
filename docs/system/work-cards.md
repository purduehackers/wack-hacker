# Discord work cards

Short replies stay in a single ordinary message. The bot edits that message
into a card for tool activity, delegated progress, input, approval, connection
requests, failures, cancellations or responses longer than 1,500 characters.
The card keeps its original title across edits and restarts. Scheduled prompts
use “Your request” to keep the instructions out of the title.

Card edits never ping the requester. Input and approval requests have their own
messages so Discord can notify the right person. When the request ends, the bot
removes its controls and leaves the question and decision visible.

## Long answers

The card previews up to 1,900 characters. For longer replies, the bot puts the
complete answer and recovery instructions in `wack-<id>-response.md`. It
reconciles this file and any charts together so an attachment edit preserves
both. Charts have priority within the ten-file, 24 MB budget. If Markdown
doesn't fit or Discord rejects the upload, the bot sends the entire text in
order across messages. Chart uploads still require attachment permission.

The renderer checkpoints message IDs and file and embed state under the render
lease. If Discord reports the original message missing, the bot saves a new
generation before posting its replacement. Retries reuse that generation's
nonce and reconcile the replacement's files and embeds.

## Buttons and access

The bot replies privately to each click. It checks the saved destination,
current message ID and applied revision, then refreshes channel access and
message history permissions. Private threads also require membership or
permission to manage threads. The Redis records expire after seven days.
Existing Discord messages and uploads remain readable under Discord's rules.

- **Details** shows the latest status. The requester and organizers can also
  see diagnostic information, such as the session ID and tool activity.
- **Full result** reads the current answer on a clipped card. If a private
  upload fails, the bot delivers the full text in private follow-up messages.
  Older read buttons can show a newer applied revision on the same card.
- [**Stop**](task-cancellation.md) requires a matching live turn on a verified
  Eve 1.30 deployment. Only the requester can stop the current revision.
  “Stop requested” means the request was saved. “Stopping” means the agent
  accepted it. “Cancelled” requires confirmation and leaves earlier actions
  in effect.
