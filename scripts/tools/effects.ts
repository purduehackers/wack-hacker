/** @fileoverview Each operation has a private thread so its Eve turn can finish independently. */
export const privateRoom = "100000000000000040";
export const approver = "100000000000000041";
export const member = "100000000000000042";
export const role = "100000000000000043";
const weekly = {
  type: "recurring",
  cron: "0 18 * * 5",
  timezone: "America/Indiana/Indianapolis",
} as const;
export const effects = [
  {
    tool: "organizer_action",
    source: "100000000000000044",
    thread: "100000000000000045",
    request: "Announce the room change here.",
    input: { kind: "announce", content: "We moved to the atrium." },
    outcome: "confirmed",
  },
  {
    tool: "organizer_action",
    source: "100000000000000046",
    thread: "100000000000000047",
    request: "Give the volunteer role to our new helper.",
    input: { kind: "grant", roleId: role, memberId: member },
    outcome: "confirmed",
  },
  {
    tool: "organizer_action",
    source: "100000000000000048",
    thread: "100000000000000049",
    request: "Update the channel topic for the room change.",
    input: { kind: "topic", previous: "Main hall", topic: "Atrium" },
    outcome: "unknown",
  },
  {
    tool: "organizer_action",
    source: "100000000000000050",
    thread: "100000000000000051",
    request: "Announce the meeting cancellation.",
    input: { kind: "announce", content: "Tonight’s meeting is cancelled." },
    outcome: "denied",
  },
  {
    tool: "reminder",
    source: "100000000000000054",
    thread: "100000000000000055",
    request: "Remind us every Friday at 6 PM to bring the badge printer.",
    input: { action: "create", text: "Bring the badge printer.", schedule: weekly },
    outcome: "confirmed",
  },
  {
    tool: "reminder",
    source: "100000000000000056",
    thread: "100000000000000057",
    request: "Remind us every Friday at 6 PM to bring the shirts.",
    input: { action: "create", text: "Bring the shirts.", schedule: weekly },
    outcome: "denied",
  },
] as const;
