/** @fileoverview Servers own the schemas. Wack decides which operations each Discord role can request. */

import { z, json as jsonType } from "zod";

import type { OperationInfo } from "./catalog.ts";
import type { DomainAccessDescriptor } from "./lib/policy/domain-tools.ts";

const rules = {
  read: { risk: "read" },
  adminRead: { risk: "read", resource: "admin" },
  edit: { risk: "edit" },
  communication: { risk: "communication" },
  write: { risk: "write" },
  adminWrite: { risk: "write", resource: "admin" },
  membership: { risk: "membership" },
  destructive: { risk: "destructive" },
  adminDestructive: { risk: "destructive", resource: "admin" },
} as const satisfies Record<string, DomainAccessDescriptor>;

const args = z.record(z.string(), jsonType());
export const remote = new Map<string, OperationInfo>();
function allow(provider: string, permissions: Partial<Record<keyof typeof rules, string>>) {
  const entries = new Map(Object.entries(permissions));
  for (const [name, access] of Object.entries(rules)) {
    const list = entries.get(name);
    for (const method of list?.split(/\s+/u) ?? []) {
      const key = provider + "__" + method;
      remote.set(key, {
        domain: provider,
        name: method,
        key,
        spec: { access, input: args },
      });
    }
  }
}

allow("buffer", {
  read: `get_account get_aggregated_post_metrics get_channel get_post get_post_template list_assets list_channels list_idea_groups
list_ideas list_post_templates list_posts`,
  edit: `create_idea create_post_template update_post_template upload_asset`,
  destructive: `create_post edit_post`,
  adminDestructive: `delete_post delete_post_template`,
});

allow("cloudflare", {
  destructive: `execute`,
  read: `d1_studio dns_records docs search whoami workers_diagram`,
});

allow("cms", {
  edit: `createEmails createHackNightSessions createMicrogrants createRsvps createShelter
updateEmails updateHackNightSessions updateMicrogrants updateRsvps updateShelter`,
  write: `createEvents updateEvents`,
  destructive: `deleteEmails deleteEvents deleteHackNightSessions deleteMedia deleteMicrogrants deleteRsvps deleteShelter`,
  read: `findEmails findEvents findHackNightSessions findMedia findMicrogrants findRsvps
findShelter`,
  membership: `createUsers deleteUsers updateUsers createServiceAccounts deleteServiceAccounts updateServiceAccounts`,
  adminRead: `findUsers findServiceAccounts`,
});

allow("discord", {
  read: `fetch_messages get_audit_log get_auto_mod_rule get_channel get_guild_preview get_member
get_message get_server_info get_vanity_url list_archived_threads list_auto_mod_rules
list_channels list_emojis list_events list_guild_webhooks list_members list_roles
list_stickers list_threads list_webhooks search_members search_messages`,
  adminRead: `list_bans list_invites`,
  edit: `add_reaction remove_reaction set_nickname edit_thread`,
  communication: `crosspost_message edit_message create_thread create_thread_from_message`,
  write: `create_auto_mod_rule create_channel create_emoji create_event create_sticker
create_webhook edit_channel edit_emoji edit_event edit_sticker edit_webhook
follow_announcement_channel pin_message unpin_message update_auto_mod_rule`,
  adminWrite: `clear_timeout create_invite timeout_member unban_member update_guild`,
  membership: `create_role delete_role edit_role ban_member kick_member`,
  destructive: `delete_auto_mod_rule delete_channel delete_emoji delete_event delete_message delete_sticker delete_thread delete_webhook remove_all_reactions`,
  adminDestructive: `bulk_delete_messages delete_invite`,
});

allow("figma", {
  read: `get_comments get_design_context get_figjam get_libraries get_metadata get_screenshot
get_variable_defs`,
});

allow("github", {
  destructive: `actions_run_trigger merge_pull_request delete_file`,
  communication: `add_issue_comment create_pull_request issue_write pull_request_review_write update_issue_comment update_pull_request`,
  write: `create_or_update_file create_repository label_write projects_write`,
  read: `actions_get actions_list get_commit get_file_contents get_latest_release get_release_by_tag
get_repository_tree issue_read list_branches list_commits list_issues list_pull_requests
list_releases list_repository_collaborators list_tags projects_get projects_list
pull_request_read search_code search_issues search_pull_requests search_repositories`,
});

allow("hunter", {
  read: `Email-Count Domain-Search Email-Finder Email-Verifier`,
});

allow("linear", {
  communication: `EditComment PostComment SetReminder CreateProjectUpdate CreateInitiativeUpdate UpdateProjectUpdate UpdateInitiativeUpdate`,
  edit: `CreateCustomerRequest CreateDocument CreateInitiative CreateIssue
CreateIssueLabel CreateProject CreateProjectMilestone RestoreIssue RestoreProject
UpdateCycle UpdateCustomerRequest UpdateDocument UpdateInitiative UpdateIssue
UpdateIssueLabel UpdateProject UpdateProjectMilestone`,
  destructive: `DeleteComment DeleteIssue DeleteIssueLabel DeleteProject`,
  read: `ListCustomerRequests ListCycles ListInitiativeUpdates ListInitiativesInView ListIssueLabels
ListTeams ListIssues ListProjectUpdates ListProjects ListTeamMembers ListUsers QueryInitiativeActivity
QueryIssueActivity QueryProjectActivity RetrieveEntities SearchEntities SuggestIssueProperties`,
  membership: `AddTeamMember RemoveTeamMember UpdateTeamMemberRole`,
});

allow("notion", {
  read: `API-retrieve-a-data-source API-list-data-source-templates API-get-block-children API-get-self API-get-user API-get-users API-post-search
API-query-data-source API-retrieve-a-block API-retrieve-a-comment API-retrieve-a-database
API-retrieve-a-page API-retrieve-a-page-property API-retrieve-page-markdown`,
  destructive: `API-delete-a-block`,
  communication: `API-create-a-comment`,
  edit: `API-create-a-data-source API-patch-block-children API-patch-page API-post-page API-update-a-block`,
  write: `API-update-a-data-source API-move-page API-update-page-markdown`,
});

allow("resend", {
  read: `get-broadcast get-contact get-domain get-email list-broadcasts list-contacts list-domains
list-emails list-segments`,
  edit: `create-broadcast create-contact update-contact`,
  communication: `send-email send-broadcast`,
});

allow("sentry", {
  adminWrite: `create_project create_team`,
  adminDestructive: `delete_alert_rule`,
  read: `find_project_members find_alert_rules find_dsns find_monitors find_organizations find_projects find_releases
find_teams get_alert_rule get_issue_details get_issue_tag_values get_monitor_details
get_release_details get_replay_details get_trace_details search_issue_events search_issues
search_logs search_metrics search_replays search_traces whoami`,
  edit: `update_issue`,
  write: `create_alert_rule update_alert_rule create_dsn update_project`,
});

allow("vercel", {
  destructive: `approve_rolling_release_stage assign_alias complete_rolling_release create_global_config_token create_project_env create_sdk_key delete_session_snapshot edit_project_env pause_project remove_record request_promote request_rollback unpause_project update_attack_challenge_mode`,
  write: `cancel_deployment create_global_config extend_session_timeout invalidate_by_src_images
invalidate_by_tags issue_cert kill_session_command patch_global_config_items stop_session update_global_config verify_project_domain`,
  read: `artifact_query filter_project_envs get_active_attack_status get_agent_run get_alias
get_auth_user get_cert_by_id get_configuration get_custom_environment get_deployment
get_deployment_feature_flags get_deployment_file_contents get_domain get_domain_availability
get_domain_config get_domain_price get_drain get_firewall_config get_flag get_flag_segment
get_flag_settings get_global_config get_global_config_backup get_global_config_item
get_global_config_token get_observability_configuration_projects get_order get_project
get_project_domain get_project_env get_records get_remote_cache_status get_rolling_release
get_rolling_release_billing_status get_rolling_release_config get_runtime_errors
get_runtime_logs get_session get_session_command get_session_command_logs get_session_snapshot
get_team get_webhooks git_namespaces list_access_group_members list_access_groups
list_agent_runs list_aliases list_billing_charges list_deployment_aliases
list_deployment_events list_deployment_files list_deployments list_domains list_drains
list_event_types list_feature_flag_sdk_keys list_flag_segments list_flag_versions list_flags
list_global_config_backups list_global_config_items list_global_config_tokens
list_global_configs list_integration_configurations list_project_domains list_integration_billing_plans list_integration_configuration_products list_project_custom_environments
list_project_route_versions list_project_routes list_projects list_promote_aliases
list_session_commands list_session_snapshots list_sessions list_supported_tlds
list_team_flag_settings list_team_flags list_team_members list_teams list_user_events
read_access_group search_repo search_vercel_documentation`,
});

/** An email edit can retrigger a previously set send flag. */
export function blast(op: Pick<OperationInfo, "key">, input: unknown) {
  if (op.key === "resend__create-broadcast") {
    const draft = args.safeParse(input).data;
    return !!(draft?.send || draft?.sendNow || draft?.scheduledAt || draft?.scheduled_at);
  }
  if (!/^cms__(?:create|update)(?:Emails|Events)$/u.test(op.key)) return false;
  const payload = args.safeParse(input).data;
  const data = args.safeParse(payload?.data).data;
  const flag = payload?.send || data?.send;
  return (
    !!flag ||
    (op.key === "cms__updateEmails" && payload?.send === undefined && data?.send === undefined)
  );
}
