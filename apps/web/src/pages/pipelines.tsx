// Pipelines: the list, and one pipeline with its graph, schedules, manual run and recent runs.

import { TriggerRuleSchema } from "@job-jockey/proto";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ActiveCounts,
  ConfigFile,
  Empty,
  KeyValues,
  PipelineRunsTable,
  QueryView,
  ScheduleExpressions,
  SchedulesTable,
  Section,
  useConsole,
} from "../components.tsx";
import type { RunOverride } from "../data.ts";
import { pipelineYaml } from "../document.ts";
import { DurationChart } from "../DurationChart.tsx";
import {
  describeConcurrency,
  describeNotifications,
  lowerLabel,
  overridableFields,
} from "../format.ts";
import { PipelineGraph } from "../PipelineGraph.tsx";
import { RunForm } from "../RunForm.tsx";
import { ScheduleActivation } from "../ScheduleActivation.tsx";
import { historyRefresh, listRefresh } from "./executions.tsx";

export function PipelinesPage() {
  const { api } = useConsole();
  const pipelines = useQuery({
    queryKey: ["pipelines"],
    queryFn: () => api.listPipelines(),
    refetchInterval: (q) => listRefresh(q.state.data),
  });
  return (
    <>
      <h1>Pipelines</h1>
      <QueryView query={pipelines}>
        {(items) =>
          items.length === 0 ? (
            <Empty>No pipelines. Pipelines are defined in config/pipelines.</Empty>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Nodes</th>
                  <th>Owner</th>
                  <th>Schedules</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {items.map((p) => (
                  <tr key={p.name}>
                    <td>
                      <Link to="/pipelines/$name" params={{ name: p.name }}>
                        {p.name}
                      </Link>
                      <ActiveCounts
                        running={p.runningCount}
                        pending={p.pendingCount}
                        link={(status, label) => (
                          <Link to="/pipeline-runs" search={{ pipeline: p.name, status }}>
                            {label}
                          </Link>
                        )}
                      />
                    </td>
                    <td>{p.nodes.length}</td>
                    <td>{p.ownerTeam}</td>
                    <td>
                      <ScheduleExpressions schedules={p.schedules} />
                    </td>
                    <td>{p.description ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </QueryView>
    </>
  );
}

export function PipelinePage() {
  const { name } = useParams({ from: "/pipelines/$name" });
  const { api } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pipeline = useQuery({ queryKey: ["pipeline", name], queryFn: () => api.getPipeline(name) });
  const runs = useQuery({
    queryKey: ["pipeline-runs", { pipeline: name }],
    queryFn: () => api.listPipelineRuns({ pipeline: name, limit: 20 }),
    refetchInterval: (q) => historyRefresh(q.state.data),
  });
  const run = useMutation({
    mutationFn: ({ override, key }: { override: RunOverride; key: string }) =>
      api.runPipeline(name, override, key),
    onSuccess: (started) => {
      void queryClient.invalidateQueries({ queryKey: ["pipeline-runs"] });
      void navigate({ to: "/pipeline-runs/$id", params: { id: started.id } });
    },
  });

  return (
    <>
      <p className="breadcrumbs">
        <Link to="/pipelines">Pipelines</Link> /
      </p>
      <h1>{name}</h1>
      <QueryView query={pipeline}>
        {(p) => (
          <>
            {p.description && <p>{p.description}</p>}
            <Section title="Nodes">
              <PipelineGraph nodes={p.nodes} />
              <table>
                <thead>
                  <tr>
                    <th>Node</th>
                    <th>Job</th>
                    <th>Depends on</th>
                    <th>Trigger rule</th>
                    <th>Input</th>
                  </tr>
                </thead>
                <tbody>
                  {p.nodes.map((n) => (
                    <tr key={n.id}>
                      <td>{n.id}</td>
                      <td>
                        <Link to="/jobs/$name" params={{ name: n.job }}>
                          {n.job}
                        </Link>
                      </td>
                      <td>{n.dependsOn.join(", ") || "—"}</td>
                      <td>
                        {n.dependsOn.length > 0
                          ? lowerLabel(TriggerRuleSchema, n.triggerRule)
                          : "—"}
                      </td>
                      <td>
                        <code>{JSON.stringify(n.input ?? {})}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <Section title="Definition">
              <KeyValues
                items={[
                  ["Owner", p.ownerTeam],
                  ["Timeout", `${p.timeoutSeconds}s for the whole run`],
                  ["Concurrency", describeConcurrency(p.concurrency)],
                  ["Notifications", describeNotifications(p.notifications)],
                  ["Manual overrides", overridableFields(p.manualRun).join(", ") || "none"],
                ]}
              />
              <ConfigFile path={`config/pipelines/${p.name}.yaml`} content={pipelineYaml(p)} />
            </Section>
            <Section title="Schedules">
              <SchedulesTable
                schedules={p.schedules}
                activation={(s) => (
                  <ScheduleActivation owner={{ kind: "pipeline", name: p.name }} schedule={s} />
                )}
              />
            </Section>
            <Section title="Run">
              <RunForm
                overridable={overridableFields(p.manualRun)}
                defaults={{
                  timeoutSeconds: p.timeoutSeconds,
                  inputHelp: "merged over each node's input for this run",
                }}
                onRun={(override, key) => run.mutateAsync({ override, key })}
              />
            </Section>
          </>
        )}
      </QueryView>
      <Section
        title="Recent runs"
        actions={
          <Link to="/pipeline-runs" search={{ pipeline: name }}>
            All runs
          </Link>
        }
      >
        <QueryView query={runs}>
          {(page) => (
            <>
              <DurationChart
                items={page.items}
                label="Duration of recent runs"
                onOpen={(id) => void navigate({ to: "/pipeline-runs/$id", params: { id } })}
              />
              <PipelineRunsTable items={page.items} showPipeline={false} />
            </>
          )}
        </QueryView>
      </Section>
    </>
  );
}
