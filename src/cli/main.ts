#!/usr/bin/env node
import { runCli } from "./app.js";

const exitCode = await runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdin: process.stdin,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});
if (process.argv[2] === "mcp") {
  // stdio server: once the client closes stdin the panel is gone; do not wait for active jobs.
  process.exit(exitCode);
}
process.exitCode = exitCode;
