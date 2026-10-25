// Starts a manual run. Only the fields the definition lists in manualRun.overridable can be
// overridden, and only for this run. One Idempotency-Key per form, so a double submit (or a retry
// after a lost response) starts one run.
import type { JsonObject } from "@bufbuild/protobuf";
import { type FormEvent, useState } from "react";
import { useCanExecute } from "./components.tsx";
import type { RunOverride } from "./data.ts";

export function RunForm({
  overridable,
  onRun,
}: {
  overridable: string[];
  onRun: (override: RunOverride, idempotencyKey: string) => Promise<unknown>;
}) {
  const canExecute = useCanExecute();
  const [input, setInput] = useState("{}");
  const [timeoutSeconds, setTimeoutSeconds] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  if (!canExecute) {
    return <p className="muted">Running needs the operator role (or the execute scope).</p>;
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const built = overrideOf(overridable, input, timeoutSeconds);
    if ("error" in built) {
      setError(built.error);
      return;
    }
    const { override } = built;
    setError(null);
    setPending(true);
    try {
      await onRun(override, idempotencyKey);
      setIdempotencyKey(crypto.randomUUID());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="run-form" onSubmit={(e) => void submit(e)}>
      {overridable.includes("input") && (
        <label>
          Input (JSON, merged over the defaults for this run)
          <textarea
            rows={4}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            spellCheck={false}
          />
        </label>
      )}
      {overridable.includes("timeoutSeconds") && (
        <label>
          Timeout (seconds, empty for the default)
          <input
            type="number"
            min={1}
            value={timeoutSeconds}
            onChange={(e) => setTimeoutSeconds(e.target.value)}
          />
        </label>
      )}
      {overridable.length === 0 && (
        <p className="muted">Runs with the defaults (nothing may be overridden).</p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div>
        <button type="submit" className="primary" disabled={pending}>
          {pending ? "Starting…" : "Run now"}
        </button>
      </div>
    </form>
  );
}

// The override the form describes, or why it is invalid.
function overrideOf(
  overridable: string[],
  input: string,
  timeoutSeconds: string,
): { override: RunOverride } | { error: string } {
  const override: RunOverride = {};
  if (overridable.includes("input")) {
    const parsed = parseInput(input);
    if (typeof parsed === "string") return { error: parsed };
    if (Object.keys(parsed).length > 0) override.input = parsed;
  }
  if (overridable.includes("timeoutSeconds") && timeoutSeconds !== "") {
    const seconds = Number(timeoutSeconds);
    if (!Number.isInteger(seconds) || seconds < 1) {
      return { error: "Timeout must be a whole number of seconds." };
    }
    override.timeoutSeconds = seconds;
  }
  return { override };
}

// The input as a JSON object, or an error message.
function parseInput(input: string): JsonObject | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input || "{}");
  } catch {
    return "Input must be valid JSON.";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "Input must be a JSON object.";
  }
  return parsed as JsonObject;
}
