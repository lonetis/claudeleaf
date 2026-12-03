#!/usr/bin/env node
/**
 * Claudeleaf command-line interface.
 *
 * No configuration is required: run `claudeleaf login` once, then operate on any project
 * by id or name. Commands take only operation arguments; they live in `cliCommands.ts`.
 */

import process from "node:process";

import { OverleafClient } from "./client.js";
import { COMMANDS, helpFor, helpForName, overviewText, parseArgs, runCommand, suggest, type Io } from "./cliCommands.js";
import { Config } from "./config.js";
import { ClaudeleafError } from "./errors.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const io: Io = {
  log: (line) => console.log(line),
  raw: (text) => void process.stdout.write(text),
  stdin: readStdin,
};

/** A short error for an unknown command or help topic, with a "did you mean" when it looks like a typo. */
function unknown(word: string | undefined): number {
  const guess = word ? suggest(word) : undefined;
  console.error(`error: unknown command or topic '${word}'${guess ? `. Did you mean '${guess}'?` : ""}`);
  console.error("Run `claudeleaf help` to see what is available.");
  return 1;
}

async function run(argv: string[]): Promise<number> {
  const command = argv[0];
  const parsed = parseArgs(argv.slice(1));

  if (!command) {
    console.log(overviewText());
    return 1;
  }
  if (command === "--help" || command === "-h") {
    console.log(overviewText());
    return 0;
  }
  if (command === "help") {
    const topic = argv[1];
    const text = helpFor(topic);
    if (text === undefined) return unknown(topic);
    console.log(text);
    return 0;
  }
  // `claudeleaf <command> --help` (before any `--`, where the rest is literal text)
  const dashdash = argv.indexOf("--");
  const optionArgs = dashdash === -1 ? argv.slice(1) : argv.slice(1, dashdash);
  if (optionArgs.includes("--help") || optionArgs[0] === "-h") {
    const text = helpForName(command);
    if (text === undefined) return unknown(command);
    console.log(text);
    return 0;
  }

  if (command === "mcp") {
    const { run: runMcp } = await import("./mcpServer.js");
    await runMcp();
    return 0;
  }

  const config = Config.fromEnv();

  if (command === "login") {
    const client = new OverleafClient(config);
    const cookies = await client.login();
    console.log(`Signed in. Session cached at ${config.sessionPath}`);
    console.log(`Cookies: ${Object.keys(cookies).join(", ")}`);
    return 0;
  }

  if (command === "doctor") {
    const client = new OverleafClient(config);
    console.log(`Base URL: ${config.baseUrl}`);
    console.log(`Session:  ${config.sessionPath}`);
    if (!(await client.isLoggedIn())) {
      console.log("Not signed in. Run `claudeleaf login`.");
      return 1;
    }
    console.log("Signed in: yes");
    const projects = await client.listProjects();
    console.log(`Projects:  ${projects.length}`);
    for (const p of projects) console.log(`  ${p.id}  ${p.name}  (${p.accessLevel})`);
    console.log("All good.");
    return 0;
  }

  if (!(command in COMMANDS)) return unknown(command);

  const client = new OverleafClient(config);
  try {
    return (await runCommand(client, config, command, parsed, io)) ?? 1;
  } finally {
    client.close();
  }
}

run(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    if (err instanceof ClaudeleafError) console.error(`error: ${err.message}`);
    else console.error(err);
    process.exit(1);
  });
