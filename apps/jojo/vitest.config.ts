import { unitTestConfig } from "../../vitest.shared.ts";

// cli.ts only wires main.ts to the process; it is run by e2e/integration/config-sync.test.ts.
export default unitTestConfig(["src/cli.ts"]);
