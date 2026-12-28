/** Nitro loads the skill Markdown and Commit Overflow sticker as text, matching Bun imports. */
export default {
  rolldownConfig: { moduleTypes: { ".md": "text", ".svg": "text" } },
  // The workspace loads Python workers and WASM by package-relative URL at runtime.
  traceDeps: ["just-bash*"],
};
