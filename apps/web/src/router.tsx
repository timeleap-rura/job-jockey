// The console's screens. Routes are deep-linkable (the sign-in returns to them, and CloudFront
// serves the SPA for every path); list filters and pages live in the search params.

import { PermissionSchema, RoleSchema } from "@job-jockey/proto";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  type RouterHistory,
  redirect,
} from "@tanstack/react-router";
import { useConsole } from "./components.tsx";
import { permissionsOf } from "./data.ts";
import { lowerLabel } from "./format.ts";
import { AuditPage, auditSearch, ConfigRevisionPage } from "./pages/audit.tsx";
import {
  ExecutionPage,
  ExecutionsPage,
  executionSearch,
  pipelineRunSearch,
} from "./pages/executions.tsx";
import { JobPage, JobsPage } from "./pages/jobs.tsx";
import { PipelineRunPage, PipelineRunsPage } from "./pages/pipeline-runs.tsx";
import { PipelinePage, PipelinesPage } from "./pages/pipelines.tsx";

function Shell() {
  const { me, onLogout } = useConsole();
  const { principal } = me;
  const who =
    principal.case === "user" ? principal.value.username : `client ${principal.value?.id ?? ""}`;
  const roles =
    principal.case === "user"
      ? principal.value.roles.map((r) => lowerLabel(RoleSchema, r)).join(", ")
      : permissionsOf(me)
          .map((p) => lowerLabel(PermissionSchema, p))
          .join(", ");
  return (
    <>
      <header className="topbar">
        <Link to="/" className="brand">
          Job Jockey
        </Link>
        <nav aria-label="main">
          <Link to="/jobs" activeProps={{ className: "active" }}>
            Jobs
          </Link>
          <Link to="/pipelines" activeProps={{ className: "active" }}>
            Pipelines
          </Link>
          <Link to="/executions" activeProps={{ className: "active" }}>
            Executions
          </Link>
          <Link to="/pipeline-runs" activeProps={{ className: "active" }}>
            Pipeline runs
          </Link>
          <Link to="/audit" activeProps={{ className: "active" }}>
            Audit log
          </Link>
        </nav>
        <section className="user" aria-label="signed in user">
          <span className="who">{who}</span>
          {roles && <span className="muted"> ({roles})</span>}
          <button type="button" onClick={onLogout}>
            Logout
          </button>
        </section>
      </header>
      <main className="content">
        <Outlet />
      </main>
    </>
  );
}

const NotFound = () => (
  <>
    <h1>Not found</h1>
    <p>
      There is nothing at this address. <Link to="/jobs">Go to the jobs</Link>.
    </p>
  </>
);

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/jobs" });
  },
});
const jobsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/jobs",
  component: JobsPage,
});
const jobRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/jobs/$name",
  component: JobPage,
});
const pipelinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines",
  component: PipelinesPage,
});
const pipelineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines/$name",
  component: PipelinePage,
});
const executionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/executions",
  validateSearch: executionSearch,
  component: ExecutionsPage,
});
const executionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/executions/$id",
  component: ExecutionPage,
});
const pipelineRunsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipeline-runs",
  validateSearch: pipelineRunSearch,
  component: PipelineRunsPage,
});
const pipelineRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipeline-runs/$id",
  component: PipelineRunPage,
});

const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  validateSearch: auditSearch,
  component: AuditPage,
});
const configRevisionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/config-revisions/$id",
  component: ConfigRevisionPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  jobsRoute,
  jobRoute,
  pipelinesRoute,
  pipelineRoute,
  executionsRoute,
  executionRoute,
  pipelineRunsRoute,
  pipelineRunRoute,
  auditRoute,
  configRevisionRoute,
]);

export const createConsoleRouter = (history?: RouterHistory) =>
  createRouter({ routeTree, ...(history ? { history } : {}) });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createConsoleRouter>;
  }
}
