import { unitTestConfig } from "../../vitest.shared.ts";

export default unitTestConfig(["src/db/schema.ts", "src/**/index.ts", "src/index.ts"]);
