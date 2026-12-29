/**
 * @fileoverview GitHub configuration and common tool inputs.
 *
 * The configured organization supplies the owner. A tool caller can select the
 * repository only. Shared schemas keep validation and descriptions consistent.
 */
import { z } from "zod";

import { env as runtimeEnv } from "../env.ts";

/** The runtime blocks calls with missing credentials before the SDK reads these values. */
export const env = {
  GITHUB_APP_ID: runtimeEnv.GITHUB_APP_ID ?? "",
  GITHUB_APP_PRIVATE_KEY: runtimeEnv.GITHUB_APP_PRIVATE_KEY ?? "",
  GITHUB_APP_INSTALLATION_ID: runtimeEnv.GITHUB_APP_INSTALLATION_ID ?? "",
  GITHUB_ORG: runtimeEnv.GITHUB_ORG ?? "",
};

export const perPageField = z.int().min(1).max(100).optional().describe("Page size (default 50)");

const pageField = z.int().min(1).optional().describe("Page number (default 1)");

/** Offset-style pagination. Spread into a tool's `z.strictObject({...})`. */
export const paginationInputShape = {
  per_page: perPageField,
  page: pageField,
};

/** GitHub accepts up to 100 ASCII letters, digits, dots, dashes and underscores. */
export const repoName = z.stringFormat("github-repo-name", /^[A-Za-z0-9._-]{1,100}$/u);

export const repoField = repoName.describe("Repository name");

export const resourceId = z.int().positive();

export const username = z.string().min(1).describe("GitHub username");

export const teamSlug = z.string().min(1).describe("Team slug");
