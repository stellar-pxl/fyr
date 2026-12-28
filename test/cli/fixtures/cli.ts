import { reportError } from "../../../scripts/cli.ts";
import { deploy } from "../../../scripts/deploy.ts";
import { dev } from "../../../scripts/dev.ts";
import { prepare } from "../../../scripts/prepare.ts";

// Run the actual commands against an isolated project, with their own environment and exit code.
const [command, ...args] = process.argv.slice(2);
if (command !== "deploy" && command !== "dev" && command !== "prepare") {
  throw new Error("Expected deploy, dev or prepare");
}
const run = { deploy, dev, prepare }[command];
await run(process.cwd(), args).catch((error) => reportError(command, error));
