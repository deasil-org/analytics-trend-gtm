// Runs every check before a push, so a failing test is seen here and not after.
// Git calls it through .githooks/pre-push, which `pnpm install` turns on. The
// checks are in pre-push-steps.mjs. To run them without pushing:
//
//   node scripts/pre-push.mjs --now
//
// Files that passed are remembered, so pushing them again is instant.
// `git push --no-verify` pushes without the checks.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import steps from "./pre-push-steps.mjs";

const { setup = [], lanes, fromEnvFile = [] } = steps;

// Git tells a hook which repository it is in through GIT_DIR and others. A test
// that calls git in another folder would be sent back to this one.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
env.CI = "true";

function git(...args) {
    const result = spawnSync("git", args, { env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
}

function stop(message) {
    console.error(`\npre-push: ${message}`);
    process.exit(1);
}

// Git connects before it calls the hook, and GitHub closes a connection that is
// silent for the minutes the checks take. The setting is this clone's own, and
// is there from the next push on.
const ssh = git("config", "--default", "ssh", "--get", "core.sshCommand");
if (/(^|[\\/])ssh(\.exe)?"?(\s|$)/.test(ssh) && !/ServerAliveInterval/i.test(ssh)) {
    git("config", "core.sshCommand", `${ssh} -o ServerAliveInterval=30`);
    console.error("pre-push: from the next push on, SSH stays connected while the checks run.");
}

const now = process.argv.includes("--now");
const here = git("rev-parse", "HEAD^{tree}");
const memory = join(resolve(git("rev-parse", "--git-common-dir")), "pre-push-passed");
const passed = new Set(existsSync(memory) ? readFileSync(memory, "utf8").split("\n") : []);

if (!now) {
    // One line for each ref: <local ref> <local id> <remote ref> <remote id>. An
    // id of zeros is a deletion, and commits a remote already has are not new.
    const pushed = readFileSync(0, "utf8")
        .split("\n")
        .map((line) => line.split(" ")[1])
        .filter((id) => id && !/^0+$/.test(id))
        .filter((id) => git("rev-list", "--max-count=1", id, "--not", "--remotes") !== "");
    const untested = pushed.filter((id) => !passed.has(git("rev-parse", `${id}^{tree}`)));
    if (untested.length === 0) process.exit(0);
    const other = untested.find((id) => git("rev-parse", `${id}^{tree}`) !== here);
    if (other)
        stop(
            `${other.slice(0, 8)} is not what is checked out here, so its tests can't run.\n` +
                "Check it out and push again.",
        );
}

// With the fix for a failing test not committed, the tests would pass here and
// the push would still carry the failure.
if (!now && git("status", "--porcelain", "--untracked-files=no") !== "")
    stop(
        "there are uncommitted changes. Commit or stash them, so what is tested is what is pushed.",
    );
const dirty = git("status", "--porcelain") !== "";
if (dirty)
    console.error(
        "pre-push: there are files git doesn't have, and the checks run with them in place.",
    );

// Only the names the steps ask for: a .env can also hold live keys.
if (fromEnvFile.length > 0 && existsSync(".env"))
    for (const line of readFileSync(".env", "utf8").split("\n")) {
        const [, name, value] = /^([A-Z_]+)="?([^"\r]*)"?\r?$/.exec(line) ?? [];
        if (fromEnvFile.includes(name)) env[name] ??= value;
    }

const logs = mkdtempSync(join(tmpdir(), "pre-push-"));
let count = 0;

function run(step) {
    const log = join(logs, `${(count += 1)}.log`);
    const started = Date.now();
    return new Promise((done) => {
        const child = spawn(step.run, {
            cwd: resolve(step.in ?? "."),
            env,
            shell: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        for (const stream of [child.stdout, child.stderr])
            stream.setEncoding("utf8").on("data", (text) => (output += text));
        child.on("close", (code) => {
            writeFileSync(log, output);
            const seconds = Math.round((Date.now() - started) / 1000);
            console.error(`${code === 0 ? "  passed" : "  FAILED"}  ${step.name} (${seconds}s)`);
            done(code === 0 ? null : { ...step, log, output });
        });
    });
}

// The steps of a lane run in order and the lanes side by side. A step that
// fails doesn't stop the others, so one push shows everything that is wrong,
// except in the setup, which the rest need.
const failures = [];
console.error("pre-push: running every check");
for (const step of setup) {
    const failure = await run(step);
    if (failure) failures.push(failure);
}
if (failures.length === 0)
    await Promise.all(
        lanes.map(async (lane) => {
            for (const step of lane) {
                const failure = await run(step);
                if (failure) failures.push(failure);
            }
        }),
    );

for (const { name, log, output } of failures) {
    const lines = output.trimEnd().split("\n");
    // The failing tests by name, wherever in the output they are, then its end.
    const named = lines.filter((line) => /^\s*(FAIL|not ok|✖)\s|error TS\d/.test(line));
    console.error(`\n--- ${name}\n${[...new Set(named)].slice(0, 40).join("\n")}`);
    console.error(`${lines.slice(-25).join("\n")}\n(all of it: ${log})`);
}
if (failures.length > 0) stop(`${failures.map(({ name }) => name).join(", ")} failed.`);

if (!dirty) writeFileSync(memory, `${[...passed, here].filter(Boolean).slice(-200).join("\n")}\n`);
console.error("pre-push: everything passed.");
