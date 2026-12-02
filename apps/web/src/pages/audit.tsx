// Who ran, stopped or retried what, who activated which schedule, and what each config apply
// changed.

import { ConfigRevision_ActionSchema, ConfigRevision_KindSchema } from "@job-jockey/proto";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Empty,
  KeyValues,
  Pager,
  QueryView,
  Section,
  ShortId,
  useConsole,
} from "../components.tsx";
import type { AuditLog } from "../data.ts";
import { formatTime, lowerLabel, valueJson } from "../format.ts";

export const AUDIT_ACTIONS = [
  "execution.start",
  "execution.stop",
  "pipeline_run.start",
  "pipeline_run.stop",
  "pipeline_run.retry",
  "schedule.activate",
  "schedule.deactivate",
  "config.apply",
] as const;

export const auditSearch = (search: Record<string, unknown>) => ({
  ...(typeof search.action === "string" &&
  (AUDIT_ACTIONS as readonly string[]).includes(search.action)
    ? { action: search.action }
    : {}),
  ...(typeof search.cursor === "string" && search.cursor ? { cursor: search.cursor } : {}),
});

const Resource = ({ entry }: { entry: AuditLog }) => {
  const id = entry.resourceId;
  if (!id) return <>{entry.resourceType}</>;
  const label = <ShortId id={id} />;
  switch (entry.resourceType) {
    case "execution":
      return (
        <Link to="/executions/$id" params={{ id }}>
          {label}
        </Link>
      );
    case "pipeline_run":
      return (
        <Link to="/pipeline-runs/$id" params={{ id }}>
          {label}
        </Link>
      );
    case "schedule":
      return <ScheduleResource id={id} />;
    case "config_revision":
      return (
        <Link to="/config-revisions/$id" params={{ id }}>
          {label}
        </Link>
      );
    default:
      return (
        <>
          {entry.resourceType} {label}
        </>
      );
  }
};

// Schedules are audited by their key, "<job|pipeline>/<name>/<schedule>", which links to the job
// or pipeline.
const ScheduleResource = ({ id }: { id: string }) => {
  const [type, name, schedule] = id.split("/");
  if (!name || !schedule) return <>schedule {id}</>;
  const owner =
    type === "pipeline" ? (
      <Link to="/pipelines/$name" params={{ name }}>
        {name}
      </Link>
    ) : (
      <Link to="/jobs/$name" params={{ name }}>
        {name}
      </Link>
    );
  return (
    <>
      {owner} / {schedule}
    </>
  );
};

export function AuditPage() {
  const { api } = useConsole();
  const search = auditSearch(useSearch({ from: "/audit" }));
  const navigate = useNavigate({ from: "/audit" });
  const logs = useQuery({
    queryKey: ["audit-logs", search],
    queryFn: () => api.listAuditLogs(search),
  });
  return (
    <>
      <h1>Audit log</h1>
      <div className="filters">
        <label>
          Action
          <select
            value={search.action ?? ""}
            onChange={(e) =>
              void navigate({ search: { action: e.target.value || undefined, cursor: undefined } })
            }
          >
            <option value="">any</option>
            {AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
      </div>
      <QueryView query={logs}>
        {(page) =>
          page.items.length === 0 ? (
            <Empty>Nothing has been recorded.</Empty>
          ) : (
            <>
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Who</th>
                    <th>Action</th>
                    <th>Resource</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((e) => (
                    <tr key={e.id}>
                      <td>{formatTime(e.at)}</td>
                      <td>{e.actor}</td>
                      <td>{e.action}</td>
                      <td>
                        <Resource entry={e} />
                      </td>
                      <td>{e.detail ? <code>{JSON.stringify(valueJson(e.detail))}</code> : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager
                cursor={search.cursor}
                nextCursor={page.nextCursor}
                onPage={(cursor) => void navigate({ search: { ...search, cursor } })}
              />
            </>
          )
        }
      </QueryView>
    </>
  );
}

export function ConfigRevisionPage() {
  const { id } = useParams({ from: "/config-revisions/$id" });
  const { api } = useConsole();
  const revision = useQuery({
    queryKey: ["config-revision", id],
    queryFn: () => api.getConfigRevision(id),
  });
  return (
    <>
      <p className="breadcrumbs">
        <Link to="/audit">Audit log</Link> /
      </p>
      <h1>Config revision</h1>
      <QueryView query={revision}>
        {(r) => (
          <>
            <Section title="Summary">
              <KeyValues
                items={[
                  ["Commit", <code key="sha">{r.gitSha}</code>],
                  ["Applied by", r.appliedBy],
                  ["Applied at", formatTime(r.appliedAt)],
                ]}
              />
            </Section>
            <Section title="Changes">
              {r.changes.length === 0 ? (
                <Empty>Nothing changed.</Empty>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Kind</th>
                      <th>Name</th>
                      <th>Fields</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.changes.map((c) => (
                      <tr key={`${c.kind}/${c.name}`}>
                        <td>{lowerLabel(ConfigRevision_ActionSchema, c.action)}</td>
                        <td>{lowerLabel(ConfigRevision_KindSchema, c.kind)}</td>
                        <td>{c.name}</td>
                        <td>
                          {c.fields.map((f) => (
                            <div key={f.field}>
                              <strong>{f.field}</strong>:{" "}
                              <code>{JSON.stringify(valueJson(f.before))}</code> →{" "}
                              <code>{JSON.stringify(valueJson(f.after))}</code>
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </>
        )}
      </QueryView>
    </>
  );
}
