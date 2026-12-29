---
description: Create, edit, delete roles, and assign/remove roles from members.
---

## When to use

Use when the user wants to create, edit, or delete a role, or assign/remove a role from a member.

## Relevant tools

`create_role`, `edit_role`, `delete_role`, `assign_role`, `remove_role`

## Instructions

<creating>
- Roles require a name. Color, hoist, mentionable, and position are optional.
- Color uses hex format: '#FF0000' for red.
- Hoist (true) displays role members in a separate sidebar section.
- New roles are created at the bottom of the hierarchy by default.
</creating>

<editing>
- Only modify the fields the user asked to change.
- Changing position affects the hierarchy. Higher = more authority.
</editing>

<deleting>
- Always confirm before deleting. Removes the role from all members.
- Managed roles (created by integrations/bots) cannot be deleted.
</deleting>

<assigning>
- Resolve the role and all eligible member IDs before calling assign_role or remove_role.
- Make one call per role and operation with the full deduplicated member_id array (up to 500 per call). Never loop over single-member approvals. Do not extrapolate missing IDs from a count.
- Name the role and exact audience in approval_action. Put material selection criteria or coverage gaps in approval_subtext. Report actual successes and failures after execution.
- If the target is the requesting user, use their ID from execution context directly.
- For other users, use search_members to find the member ID.
- A member can have multiple roles simultaneously.
</assigning>
