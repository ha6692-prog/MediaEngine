import "dotenv/config";

import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";

const runId = process.env.BENCH_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const env = { ...process.env, BENCH_RUN_ID: runId };
const outputDirectory = join(process.cwd(), "benchmarks", "results", runId);
let activeChild;
let interrupted = false;

const ensureRunDirectoryIsNew = async () => {
    try {
        await access(outputDirectory);
    } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
    }
    throw new Error(
        `Benchmark output already exists: ${outputDirectory}. ` +
        "Use a new BENCH_RUN_ID to preserve the existing run."
    );
};

const run = (script) => new Promise((resolve, reject) => {
    const child = spawn(
        process.execPath,
        [`scripts/${script}`],
        { cwd: process.cwd(), env, stdio: "inherit", windowsHide: true }
    );
    activeChild = child;
    child.once("error", reject);
    child.once("exit", (code, signal) => {
        activeChild = undefined;
        if (signal) {
            reject(new Error(`${script} exited from ${signal}`));
        } else {
            resolve(code ?? 1);
        }
    });
});

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
        interrupted = true;
        activeChild?.kill(signal);
    });
}

let failed = false;
try {
    await ensureRunDirectoryIsNew();
    console.log(`Starting reproducible Stage 26 run ${runId}`);
    for (const script of [
        "benchmark-http.js",
        "benchmark-processing.js",
        "report-benchmarks.js"
    ]) {
        try {
            const exitCode = await run(script);
            if (exitCode !== 0) {
                failed = true;
                console.error(`${script} exited with code ${exitCode}`);
            }
        } catch (error) {
            failed = true;
            console.error(`${script} failed: ${error.message}`);
        }
        if (interrupted) break;
    }
} finally {
    if (interrupted) process.exitCode = 130;
    else if (failed) process.exitCode = 1;
}
