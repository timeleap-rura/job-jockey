// Human-readable output of plans and errors: plain text for terminals, Markdown for PR comments.
import type { ConfigError } from "./model.ts";
import type { Action, Plan } from "./plan.ts";

export type Format = "text" | "markdown";

const SYMBOL: Record<Action, string> = { create: "+", update: "~", delete: "-" };
const MAX_VALUE_LENGTH = 200;

export function summarize(plan: Plan): string {
  const count = (action: Action) => plan.changes.filter((c) => c.action === action).length;
  return `${count("create")} to create, ${count("update")} to update, ${count("delete")} to delete`;
}

export function renderPlan(plan: Plan, format: Format): string {
  if (plan.changes.length === 0) {
    return format === "markdown" ? "No changes." : "No changes.\n";
  }
  if (format === "text") {
    const lines = plan.changes.flatMap((c) => [
      `${SYMBOL[c.action]} ${c.kind} ${c.name}`,
      ...c.fields.map((f) => `    ${f.field}: ${value(f.before)} -> ${value(f.after)}`),
    ]);
    return `${lines.join("\n")}\n\nPlan: ${summarize(plan)}.\n`;
  }
  const rows = plan.changes.map(
    (c) =>
      `| \`${SYMBOL[c.action]}\` | ${c.kind} | \`${c.name}\` | ${c.fields.map((f) => `\`${f.field}\``).join(", ")} |`,
  );
  const details = plan.changes
    .filter((c) => c.fields.length > 0)
    .map((c) => {
      const items = c.fields.map(
        (f) => `- \`${f.field}\`: \`${md(value(f.before))}\` → \`${md(value(f.after))}\``,
      );
      return `<details><summary>${c.kind} <code>${c.name}</code></summary>\n\n${items.join("\n")}\n\n</details>`;
    });
  return [
    `**Plan: ${summarize(plan)}**`,
    "",
    "| | Kind | Name | Changed fields |",
    "| - | - | - | - |",
    ...rows,
    ...(details.length > 0 ? ["", ...details] : []),
  ].join("\n");
}

export function renderErrors(errors: ConfigError[], format: Format): string {
  const location = (e: ConfigError) => (e.path ? `${e.file} (${e.path})` : e.file);
  if (format === "text")
    return `${errors.map((e) => `error: ${location(e)}: ${e.message}`).join("\n")}\n`;
  return [
    `**${errors.length} error${errors.length === 1 ? "" : "s"}**`,
    "",
    ...errors.map((e) => `- \`${location(e)}\`: ${md(e.message)}`),
  ].join("\n");
}

function value(v: unknown): string {
  const s = v === undefined ? "(none)" : JSON.stringify(v);
  return s.length > MAX_VALUE_LENGTH ? `${s.slice(0, MAX_VALUE_LENGTH)}…` : s;
}

// Backticks would end the inline code span.
const md = (s: string) => s.replaceAll("`", "'");
