// buf.gen.yaml runs this as a local protoc plugin; see src/doc.ts.
import { runNodeJs } from "@bufbuild/protoplugin";
import { apiDocPlugin } from "../src/doc.ts";

runNodeJs(apiDocPlugin);
