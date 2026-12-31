# Integration operation reference

The [remote policy](../../apps/agent/agent/lib/providers/policy.ts) includes packaged MCP methods and Discord media methods with locally adapted schemas. The [local registry](../../apps/agent/agent/lib/providers/catalog.ts) defines Wack Hacker's own operations. The caller, credentials, available schemas, target and arguments determine which operations can run.

```mermaid
flowchart TD
    K[Operation key] --> A{Declared in a registry?}
    A -->|Remote| M[Match advertised schema and method policy]
    A -->|Local| L[Load typed adapter and required settings]
    M --> T[Evaluate resource and actual arguments]
    L --> T
    T --> C[Check current role and target]
    C --> D[Deny, read, edit or request review]
```

- **Admin** marks an explicit admin resource. [Membership changes](../architecture/authorization.md#capability-and-decision-tables) always require an admin requester and a second admin reviewer.
- **Argument-dependent effects** override the declared group. [Operation facts](../../apps/agent/agent/lib/providers/authorization.ts) recognize Cloudflare reads, DNS changes including `vercel__remove_record`, Hunter lead saves, archive operations, and outgoing mail.
- [Exa and Alexandria](../agent/history.md), [Eve tools](../../apps/agent/agent/tools/), [specialized Discord actions](../agent/actions.md) and [bot commands](../bot/runtime.md) have separate definitions.

An **edit** uses the existing write grant and dispatch claim without a prompt. **Communication** requires a draft review. Other writes affect shared resources or require additional privileges.

## Registry index

| Domain                              | Remote keys | Local keys |
| ----------------------------------- | ----------: | ---------: |
| [Badges](#badges)                   |           0 |          1 |
| [Buffer](#buffer)                   |          19 |          1 |
| [Cloudflare](#cloudflare)           |           7 |          0 |
| [Payload CMS](#payload-cms)         |          34 |          1 |
| [Commit Overflow](#commit-overflow) |           0 |          8 |
| [Discord](#discord)                 |          68 |          1 |
| [Events](#events)                   |           0 |          2 |
| [Figma](#figma)                     |           7 |          0 |
| [GitHub](#github)                   |          35 |         12 |
| [Hunter](#hunter)                   |           4 |          0 |
| [Linear](#linear)                   |          48 |          5 |
| [Public media](#public-media)       |           0 |          1 |
| [Notion](#notion)                   |          24 |          0 |
| [Short links](#short-links)         |           0 |          1 |
| [Resend](#resend)                   |          14 |          0 |
| [Sentry](#sentry)                   |          30 |          8 |
| [Vercel](#vercel)                   |         110 |          5 |
| **Total**                           |     **400** |     **46** |

## Badges

| Source | Declared rule | Exact keys      |
| ------ | ------------- | --------------- |
| Local  | write         | `badges_submit` |

## Buffer

| Source | Declared rule     | Exact keys                                                                                                                                                  |
| ------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read              | `buffer__get_account`, `buffer__get_aggregated_post_metrics`, `buffer__get_channel`, `buffer__get_post`, `buffer__get_post_template`, `buffer__list_assets` |
| Remote | read              | `buffer__list_channels`, `buffer__list_idea_groups`, `buffer__list_ideas`, `buffer__list_post_templates`, `buffer__list_posts`                              |
| Remote | edit              | `buffer__create_idea`, `buffer__create_post_template`, `buffer__update_post_template`, `buffer__upload_asset`                                               |
| Remote | destructive       | `buffer__create_post`, `buffer__edit_post`                                                                                                                  |
| Remote | Admin destructive | `buffer__delete_post`, `buffer__delete_post_template`                                                                                                       |
| Local  | read              | `buffer_metric_snapshots`                                                                                                                                   |

## Cloudflare

| Source | Declared rule | Exact keys                                                                                                                                        |
| ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `cloudflare__d1_studio`, `cloudflare__dns_records`, `cloudflare__docs`, `cloudflare__search`, `cloudflare__whoami`, `cloudflare__workers_diagram` |
| Remote | destructive   | `cloudflare__execute`                                                                                                                             |

## Payload CMS

| Source | Declared rule | Exact keys                                                                                                                                           |
| ------ | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `cms__findEmails`, `cms__findEvents`, `cms__findHackNightSessions`, `cms__findMedia`, `cms__findMicrogrants`, `cms__findRsvps`                       |
| Remote | read          | `cms__findShelter`                                                                                                                                   |
| Remote | Admin read    | `cms__findServiceAccounts`, `cms__findUsers`                                                                                                         |
| Remote | edit          | `cms__createEmails`, `cms__createHackNightSessions`, `cms__createMicrogrants`, `cms__createRsvps`, `cms__createShelter`, `cms__updateEmails`         |
| Remote | edit          | `cms__updateHackNightSessions`, `cms__updateMicrogrants`, `cms__updateRsvps`, `cms__updateShelter`                                                   |
| Remote | write         | `cms__createEvents`, `cms__updateEvents`                                                                                                             |
| Remote | membership    | `cms__createServiceAccounts`, `cms__createUsers`, `cms__deleteServiceAccounts`, `cms__deleteUsers`, `cms__updateServiceAccounts`, `cms__updateUsers` |
| Remote | destructive   | `cms__deleteEmails`, `cms__deleteEvents`, `cms__deleteHackNightSessions`, `cms__deleteMedia`, `cms__deleteMicrogrants`, `cms__deleteRsvps`           |
| Remote | destructive   | `cms__deleteShelter`                                                                                                                                 |
| Local  | edit          | `cms_upload_media`                                                                                                                                   |

## Commit Overflow

| Source | Declared rule | Exact keys                                                                                                                                                                        |
| ------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local  | read          | `commit-overflow_get_community_progress`, `commit-overflow_get_notifications`, `commit-overflow_get_project`, `commit-overflow_list_updates`, `commit-overflow_show_project_card` |
| Local  | write         | `commit-overflow_save_post`, `commit-overflow_unsave_post`                                                                                                                        |
| Local  | edit          | `commit-overflow_set_notifications`                                                                                                                                               |

## Discord

| Source | Declared rule     | Exact keys                                                                                                                                                                |
| ------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read              | `discord__fetch_messages`, `discord__get_audit_log`, `discord__get_auto_mod_rule`, `discord__get_channel`, `discord__get_guild_preview`, `discord__get_member`            |
| Remote | read              | `discord__get_message`, `discord__get_server_info`, `discord__get_vanity_url`, `discord__list_archived_threads`, `discord__list_auto_mod_rules`, `discord__list_channels` |
| Remote | read              | `discord__list_emojis`, `discord__list_events`, `discord__list_guild_webhooks`, `discord__list_members`, `discord__list_roles`, `discord__list_stickers`                  |
| Remote | read              | `discord__list_threads`, `discord__list_webhooks`, `discord__search_members`, `discord__search_messages`                                                                  |
| Remote | Admin read        | `discord__list_bans`, `discord__list_invites`                                                                                                                             |
| Remote | edit              | `discord__add_reaction`, `discord__edit_thread`, `discord__remove_reaction`, `discord__set_nickname`                                                                      |
| Remote | write             | `discord__create_auto_mod_rule`, `discord__create_channel`, `discord__create_emoji`, `discord__create_event`, `discord__create_sticker`, `discord__create_webhook`        |
| Remote | write             | `discord__edit_channel`, `discord__edit_emoji`, `discord__edit_event`, `discord__edit_sticker`, `discord__edit_webhook`, `discord__follow_announcement_channel`           |
| Remote | write             | `discord__pin_message`, `discord__unpin_message`, `discord__update_auto_mod_rule`                                                                                         |
| Remote | communication     | `discord__create_thread`, `discord__create_thread_from_message`, `discord__crosspost_message`, `discord__edit_message`                                                    |
| Remote | Admin write       | `discord__clear_timeout`, `discord__create_invite`, `discord__timeout_member`, `discord__unban_member`, `discord__update_guild`                                           |
| Remote | membership        | `discord__ban_member`, `discord__create_role`, `discord__delete_role`, `discord__edit_role`, `discord__kick_member`                                                       |
| Remote | destructive       | `discord__delete_auto_mod_rule`, `discord__delete_channel`, `discord__delete_emoji`, `discord__delete_event`, `discord__delete_message`, `discord__delete_sticker`        |
| Remote | destructive       | `discord__delete_thread`, `discord__delete_webhook`, `discord__remove_all_reactions`                                                                                      |
| Remote | Admin destructive | `discord__bulk_delete_messages`, `discord__delete_invite`                                                                                                                 |
| Local  | membership        | `discord_position_role`                                                                                                                                                   |

## Events

| Source | Declared rule | Exact keys                               |
| ------ | ------------- | ---------------------------------------- |
| Local  | write         | `events_hack_night`, `events_image_drop` |

## Figma

| Source | Declared rule | Exact keys                                                                                                                                      |
| ------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `figma__get_comments`, `figma__get_design_context`, `figma__get_figjam`, `figma__get_libraries`, `figma__get_metadata`, `figma__get_screenshot` |
| Remote | read          | `figma__get_variable_defs`                                                                                                                      |

## GitHub

| Source | Declared rule | Exact keys                                                                                                                                                                            |
| ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `github__actions_get`, `github__actions_list`, `github__get_commit`, `github__get_file_contents`, `github__get_latest_release`, `github__get_release_by_tag`                          |
| Remote | read          | `github__get_repository_tree`, `github__issue_read`, `github__list_branches`, `github__list_commits`, `github__list_issues`, `github__list_pull_requests`                             |
| Remote | read          | `github__list_releases`, `github__list_repository_collaborators`, `github__list_tags`, `github__projects_get`, `github__projects_list`, `github__pull_request_read`                   |
| Remote | read          | `github__search_code`, `github__search_issues`, `github__search_pull_requests`, `github__search_repositories`                                                                         |
| Remote | communication | `github__add_issue_comment`, `github__create_pull_request`, `github__issue_write`, `github__pull_request_review_write`, `github__update_issue_comment`, `github__update_pull_request` |
| Remote | write         | `github__create_or_update_file`, `github__create_repository`, `github__label_write`, `github__projects_write`                                                                         |
| Remote | destructive   | `github__actions_run_trigger`, `github__delete_file`, `github__merge_pull_request`                                                                                                    |
| Local  | membership    | `github_add_collaborator`, `github_add_team_member`, `github_cancel_repo_invitation`, `github_invite_org_member`, `github_remove_collaborator`, `github_remove_org_member`            |
| Local  | membership    | `github_remove_team_member`                                                                                                                                                           |
| Local  | read          | `github_get_org_member`, `github_list_org_members`, `github_list_team_members`, `github_list_teams`                                                                                   |
| Local  | Admin read    | `github_list_repo_invitations`                                                                                                                                                        |

## Hunter

| Source | Declared rule | Exact keys                                                                                       |
| ------ | ------------- | ------------------------------------------------------------------------------------------------ |
| Remote | read          | `hunter__Email-Count`, `hunter__Domain-Search`, `hunter__Email-Finder`, `hunter__Email-Verifier` |

## Linear

| Source | Declared rule | Exact keys                                                                                                                                                              |
| ------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `linear__ListCustomerRequests`, `linear__ListCycles`, `linear__ListInitiativeUpdates`, `linear__ListInitiativesInView`, `linear__ListIssueLabels`, `linear__ListIssues` |
| Remote | read          | `linear__ListProjectUpdates`, `linear__ListProjects`, `linear__ListTeamMembers`, `linear__ListTeams`, `linear__ListUsers`, `linear__QueryInitiativeActivity`            |
| Remote | read          | `linear__QueryIssueActivity`, `linear__QueryProjectActivity`, `linear__RetrieveEntities`, `linear__SearchEntities`, `linear__SuggestIssueProperties`                    |
| Remote | edit          | `linear__CreateCustomerRequest`, `linear__CreateDocument`, `linear__CreateInitiative`, `linear__CreateIssue`, `linear__CreateIssueLabel`, `linear__CreateProject`       |
| Remote | edit          | `linear__CreateProjectMilestone`, `linear__RestoreIssue`, `linear__RestoreProject`, `linear__UpdateCustomerRequest`, `linear__UpdateCycle`, `linear__UpdateDocument`    |
| Remote | edit          | `linear__UpdateInitiative`, `linear__UpdateIssue`, `linear__UpdateIssueLabel`, `linear__UpdateProject`, `linear__UpdateProjectMilestone`                                |
| Remote | communication | `linear__CreateInitiativeUpdate`, `linear__CreateProjectUpdate`, `linear__EditComment`, `linear__PostComment`, `linear__SetReminder`, `linear__UpdateInitiativeUpdate`  |
| Remote | communication | `linear__UpdateProjectUpdate`                                                                                                                                           |
| Remote | membership    | `linear__AddTeamMember`, `linear__RemoveTeamMember`, `linear__UpdateTeamMemberRole`                                                                                     |
| Remote | destructive   | `linear__DeleteComment`, `linear__DeleteIssue`, `linear__DeleteIssueLabel`, `linear__DeleteProject`                                                                     |
| Local  | membership    | `linear_delete_invite`, `linear_invite_user`, `linear_suspend_user`, `linear_unsuspend_user`                                                                            |
| Local  | Admin read    | `linear_list_invites`                                                                                                                                                   |

## Public media

| Source | Declared rule | Exact keys      |
| ------ | ------------- | --------------- |
| Local  | write         | `publish_media` |

## Notion

| Source | Declared rule | Exact keys                                                                                                                                                                                                |
| ------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `notion__API-get-block-children`, `notion__API-get-self`, `notion__API-get-user`, `notion__API-get-users`, `notion__API-list-data-source-templates`, `notion__API-post-search`                            |
| Remote | read          | `notion__API-query-data-source`, `notion__API-retrieve-a-block`, `notion__API-retrieve-a-comment`, `notion__API-retrieve-a-data-source`, `notion__API-retrieve-a-database`, `notion__API-retrieve-a-page` |
| Remote | read          | `notion__API-retrieve-a-page-property`, `notion__API-retrieve-page-markdown`                                                                                                                              |
| Remote | communication | `notion__API-create-a-comment`                                                                                                                                                                            |
| Remote | edit          | `notion__API-create-a-data-source`, `notion__API-patch-block-children`, `notion__API-patch-page`, `notion__API-post-page`, `notion__API-update-a-block`                                                   |
| Remote | write         | `notion__API-move-page`, `notion__API-update-a-data-source`, `notion__API-update-page-markdown`                                                                                                           |
| Remote | destructive   | `notion__API-delete-a-block`                                                                                                                                                                              |

## Short links

| Source | Declared rule | Exact keys          |
| ------ | ------------- | ------------------- |
| Local  | edit          | `create_phack_link` |

## Resend

| Source | Declared rule | Exact keys                                                                                                                                    |
| ------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `resend__get-broadcast`, `resend__get-contact`, `resend__get-domain`, `resend__get-email`, `resend__list-broadcasts`, `resend__list-contacts` |
| Remote | read          | `resend__list-domains`, `resend__list-emails`, `resend__list-segments`                                                                        |
| Remote | edit          | `resend__create-broadcast`, `resend__create-contact`, `resend__update-contact`                                                                |
| Remote | communication | `resend__send-broadcast`, `resend__send-email`                                                                                                |

## Sentry

| Source | Declared rule     | Exact keys                                                                                                                                                              |
| ------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read              | `sentry__find_alert_rules`, `sentry__find_dsns`, `sentry__find_monitors`, `sentry__find_organizations`, `sentry__find_project_members`, `sentry__find_projects`         |
| Remote | read              | `sentry__find_releases`, `sentry__find_teams`, `sentry__get_alert_rule`, `sentry__get_issue_details`, `sentry__get_issue_tag_values`, `sentry__get_monitor_details`     |
| Remote | read              | `sentry__get_release_details`, `sentry__get_replay_details`, `sentry__get_trace_details`, `sentry__search_issue_events`, `sentry__search_issues`, `sentry__search_logs` |
| Remote | read              | `sentry__search_metrics`, `sentry__search_replays`, `sentry__search_traces`, `sentry__whoami`                                                                           |
| Remote | write             | `sentry__create_alert_rule`, `sentry__create_dsn`, `sentry__update_alert_rule`, `sentry__update_project`                                                                |
| Remote | edit              | `sentry__update_issue`                                                                                                                                                  |
| Remote | Admin write       | `sentry__create_project`, `sentry__create_team`                                                                                                                         |
| Remote | Admin destructive | `sentry__delete_alert_rule`                                                                                                                                             |
| Local  | membership        | `sentry_add_member_to_platform`, `sentry_add_team_member`, `sentry_remove_member_from_platform`, `sentry_remove_team_member`, `sentry_update_member_role`               |
| Local  | read              | `sentry_get_member`, `sentry_list_members`, `sentry_list_team_members`                                                                                                  |

## Vercel

| Source | Declared rule | Exact keys                                                                                                                                                                                                                                |
| ------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote | read          | `vercel__artifact_query`, `vercel__filter_project_envs`, `vercel__get_active_attack_status`, `vercel__get_agent_run`, `vercel__get_alias`, `vercel__get_auth_user`                                                                        |
| Remote | read          | `vercel__get_cert_by_id`, `vercel__get_configuration`, `vercel__get_custom_environment`, `vercel__get_deployment`, `vercel__get_deployment_feature_flags`, `vercel__get_deployment_file_contents`                                         |
| Remote | read          | `vercel__get_domain`, `vercel__get_domain_availability`, `vercel__get_domain_config`, `vercel__get_domain_price`, `vercel__get_drain`, `vercel__get_firewall_config`                                                                      |
| Remote | read          | `vercel__get_flag`, `vercel__get_flag_segment`, `vercel__get_flag_settings`, `vercel__get_global_config`, `vercel__get_global_config_backup`, `vercel__get_global_config_item`                                                            |
| Remote | read          | `vercel__get_global_config_token`, `vercel__get_observability_configuration_projects`, `vercel__get_order`, `vercel__get_project`, `vercel__get_project_domain`, `vercel__get_project_env`                                                |
| Remote | read          | `vercel__get_records`, `vercel__get_remote_cache_status`, `vercel__get_rolling_release`, `vercel__get_rolling_release_billing_status`, `vercel__get_rolling_release_config`, `vercel__get_runtime_errors`                                 |
| Remote | read          | `vercel__get_runtime_logs`, `vercel__get_session`, `vercel__get_session_command`, `vercel__get_session_command_logs`, `vercel__get_session_snapshot`, `vercel__get_team`                                                                  |
| Remote | read          | `vercel__get_webhooks`, `vercel__git_namespaces`, `vercel__list_access_group_members`, `vercel__list_access_groups`, `vercel__list_agent_runs`, `vercel__list_aliases`                                                                    |
| Remote | read          | `vercel__list_billing_charges`, `vercel__list_deployment_aliases`, `vercel__list_deployment_events`, `vercel__list_deployment_files`, `vercel__list_deployments`, `vercel__list_domains`                                                  |
| Remote | read          | `vercel__list_drains`, `vercel__list_event_types`, `vercel__list_feature_flag_sdk_keys`, `vercel__list_flag_segments`, `vercel__list_flag_versions`, `vercel__list_flags`                                                                 |
| Remote | read          | `vercel__list_global_config_backups`, `vercel__list_global_config_items`, `vercel__list_global_config_tokens`, `vercel__list_global_configs`, `vercel__list_integration_billing_plans`, `vercel__list_integration_configuration_products` |
| Remote | read          | `vercel__list_integration_configurations`, `vercel__list_project_custom_environments`, `vercel__list_project_domains`, `vercel__list_project_route_versions`, `vercel__list_project_routes`, `vercel__list_projects`                      |
| Remote | read          | `vercel__list_promote_aliases`, `vercel__list_session_commands`, `vercel__list_session_snapshots`, `vercel__list_sessions`, `vercel__list_supported_tlds`, `vercel__list_team_flag_settings`                                              |
| Remote | read          | `vercel__list_team_flags`, `vercel__list_team_members`, `vercel__list_teams`, `vercel__list_user_events`, `vercel__read_access_group`, `vercel__search_repo`                                                                              |
| Remote | read          | `vercel__search_vercel_documentation`                                                                                                                                                                                                     |
| Remote | write         | `vercel__cancel_deployment`, `vercel__create_global_config`, `vercel__extend_session_timeout`, `vercel__invalidate_by_src_images`, `vercel__invalidate_by_tags`, `vercel__issue_cert`                                                     |
| Remote | write         | `vercel__kill_session_command`, `vercel__patch_global_config_items`, `vercel__stop_session`, `vercel__update_global_config`, `vercel__verify_project_domain`                                                                              |
| Remote | destructive   | `vercel__approve_rolling_release_stage`, `vercel__assign_alias`, `vercel__complete_rolling_release`, `vercel__create_global_config_token`, `vercel__create_project_env`, `vercel__create_sdk_key`                                         |
| Remote | destructive   | `vercel__delete_session_snapshot`, `vercel__edit_project_env`, `vercel__pause_project`, `vercel__remove_record`, `vercel__request_promote`, `vercel__request_rollback`                                                                    |
| Remote | destructive   | `vercel__unpause_project`, `vercel__update_attack_challenge_mode`                                                                                                                                                                         |
| Local  | membership    | `vercel_add_project_member`, `vercel_invite_team_member`, `vercel_remove_project_member`, `vercel_remove_team_member`                                                                                                                     |
| Local  | read          | `vercel_list_project_members`                                                                                                                                                                                                             |
