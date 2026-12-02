// Jobs: the list, and one job with its definition, schedules, manual run and recent executions.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ActiveCounts,
  ConfigFile,
  Empty,
  ExecutionsTable,
  Json,
  KeyValues,
  QueryView,
  ScheduleExpressions,
  SchedulesTable,
  Section,
  useConsole,
} from "../components.tsx";
import type { RunOverride } from "../data.ts";
import { jobYaml } from "../document.ts";
import { DurationChart } from "../DurationChart.tsx";
import {
  describeConcurrency,
  describeNotifications,
  overridableFields,
  runnerOf,
  targetJson,
} from "../format.ts";
import { RunForm } from "../RunForm.tsx";
import { ScheduleActivation } from "../ScheduleActivation.tsx";
import { historyRefresh, listRefresh } from "./executions.tsx";

export function JobsPage() {
  const { api } = useConsole();
  const jobs = useQuery({
    queryKey: ["jobs"],
    queryFn: () => api.listJobs(),
    refetchInterval: (q) => listRefresh(q.state.data),
  });
  return (
    <>
      <h1>Jobs</h1>
      <QueryView query={jobs}>
        {(items) =>
          items.length === 0 ? (
            <Empty>No jobs. Jobs are defined in config/jobs and applied from the repository.</Empty>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Runner</th>
                  <th>Owner</th>
                  <th>Schedules</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {items.map((j) => (
                  <tr key={j.name}>
                    <td>
                      <Link to="/jobs/$name" params={{ name: j.name }}>
                        {j.name}
                      </Link>
                      <ActiveCounts
                        running={j.runningCount}
                        pending={j.pendingCount}
                        link={(status, label) => (
                          <Link to="/executions" search={{ job: j.name, status }}>
                            {label}
                          </Link>
                        )}
                      />
                    </td>
                    <td>{runnerOf(j)}</td>
                    <td>{j.ownerTeam}</td>
                    <td>
                      <ScheduleExpressions schedules={j.schedules} />
                    </td>
                    <td>{j.description ?? ""}</td>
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

export function JobPage() {
  const { name } = useParams({ from: "/jobs/$name" });
  const { api } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const job = useQuery({ queryKey: ["job", name], queryFn: () => api.getJob(name) });
  const executions = useQuery({
    queryKey: ["executions", { job: name }],
    queryFn: () => api.listExecutions({ job: name, limit: 20 }),
    refetchInterval: (q) => historyRefresh(q.state.data),
  });
  const run = useMutation({
    mutationFn: ({ override, key }: { override: RunOverride; key: string }) =>
      api.runJob(name, override, key),
    onSuccess: (execution) => {
      void queryClient.invalidateQueries({ queryKey: ["executions"] });
      void navigate({ to: "/executions/$id", params: { id: execution.id } });
    },
  });

  return (
    <>
      <p className="breadcrumbs">
        <Link to="/jobs">Jobs</Link> /
      </p>
      <h1>{name}</h1>
      <QueryView query={job}>
        {(j) => (
          <>
            {j.description && <p>{j.description}</p>}
            <Section title="Definition">
              <KeyValues
                items={[
                  ["Owner", j.ownerTeam],
                  ["Runner", runnerOf(j)],
                  ["Timeout", `${j.timeoutSeconds}s per attempt`],
                  [
                    "Retry",
                    !j.retry || j.retry.maxAttempts === 0
                      ? "none"
                      : `up to ${j.retry.maxAttempts} times, ${j.retry.intervalSeconds}s × ${j.retry.backoffRate}^n`,
                  ],
                  ["Concurrency", describeConcurrency(j.concurrency)],
                  ["Notifications", describeNotifications(j.notifications)],
                  ["Log group", j.logGroup ?? "from the task definition"],
                  ["Manual overrides", overridableFields(j.manualRun).join(", ") || "none"],
                ]}
              />
              <h3>Target</h3>
              <Json value={targetJson(j)} label="target" />
              <h3>Input</h3>
              <Json value={j.input} label="input" />
              <ConfigFile path={`config/jobs/${j.name}.yaml`} content={jobYaml(j)} />
            </Section>
            <Section title="Schedules">
              <SchedulesTable
                schedules={j.schedules}
                activation={(s) => (
                  <ScheduleActivation owner={{ kind: "job", name: j.name }} schedule={s} />
                )}
              />
            </Section>
            <Section title="Run">
              <RunForm
                overridable={overridableFields(j.manualRun)}
                defaults={{
                  input: j.input,
                  timeoutSeconds: j.timeoutSeconds,
                  inputHelp: "replaces the job's input for this run",
                }}
                onRun={(override, key) => run.mutateAsync({ override, key })}
              />
            </Section>
          </>
        )}
      </QueryView>
      <Section
        title="Recent executions"
        actions={
          <Link to="/executions" search={{ job: name }}>
            All executions
          </Link>
        }
      >
        <QueryView query={executions}>
          {(page) => (
            <>
              <DurationChart
                items={page.items}
                label="Duration of recent executions"
                onOpen={(id) => void navigate({ to: "/executions/$id", params: { id } })}
              />
              <ExecutionsTable items={page.items} showJob={false} />
            </>
          )}
        </QueryView>
      </Section>
    </>
  );
}
