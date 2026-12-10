// The test command Stryker runs per mutant (stryker.config.json, #57): the offline suite, minus
// the two files that read src/*.ts as text (dependencies.test.js, stdout.test.js). Stryker
// rewrites the source it instruments, so those text checks fail for every mutant whatever the
// behaviour; they are static checks and gain nothing from mutation.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
const SKIP = new Set(["dependencies.test.js", "stdout.test.js"]);
const files = readdirSync("test").filter((f) => f.endsWith(".test.js") && !SKIP.has(f)).map((f) => `test/${f}`);
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
