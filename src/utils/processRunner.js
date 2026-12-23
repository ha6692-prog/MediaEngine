import { spawn } from "node:child_process";

import {
    FFMPEG_OUTPUT_LIMIT_BYTES,
    FFMPEG_MAX_TIMEOUT_MS,
    FFMPEG_PATH,
    FFMPEG_TIMEOUT_MS,
    FFPROBE_PATH
} from "../config/ffmpeg.config.js";

export class ProcessExecutionError extends Error {
    constructor(message, { code, exitCode, stdout = "", stderr = "", cause } = {}) {
        super(message, { cause });
        this.name = "ProcessExecutionError";
        this.code = code;
        this.exitCode = exitCode;
        this.stdout = stdout;
        this.stderr = stderr;
    }
}

const activeProcesses = new Set();

export const abortActiveProcesses = () => {
    for (const child of activeProcesses) {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            const killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill("SIGKILL");
                }
            }, 500);
            killTimer.unref();
            child.once("close", () => clearTimeout(killTimer));
        }
    }
};

const runProcess = (
    executable,
    args,
    {
        timeoutMs = FFMPEG_TIMEOUT_MS,
        maxOutputBytes = FFMPEG_OUTPUT_LIMIT_BYTES,
        signal,
        onStdout,
        onStderr
    } = {}
) => {
    if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
        throw new TypeError("Process arguments must be an array of strings");
    }
    if (
        !Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1
        || timeoutMs > FFMPEG_MAX_TIMEOUT_MS
    ) {
        throw new RangeError(
            `Process timeout must be an integer from 1 to ${FFMPEG_MAX_TIMEOUT_MS}`
        );
    }
    if (
        !Number.isSafeInteger(maxOutputBytes)
        || maxOutputBytes < 1
        || maxOutputBytes > FFMPEG_OUTPUT_LIMIT_BYTES
    ) {
        throw new RangeError(
            `Process output limit must be an integer from 1 to ${FFMPEG_OUTPUT_LIMIT_BYTES}`
        );
    }
    if (
        signal !== undefined
        && (
            typeof signal.aborted !== "boolean"
            || typeof signal.addEventListener !== "function"
            || typeof signal.removeEventListener !== "function"
        )
    ) {
        throw new TypeError("Process signal must be an AbortSignal");
    }

    return new Promise((resolve, reject) => {
        const stdoutChunks = [];
        const stderrChunks = [];
        let callbackChain = Promise.resolve();
        let bufferedBytes = 0;
        let timeoutTimer;
        let killTimer;
        let processError;
        let settled = false;
        let child;
        const getOutput = (chunks) => Buffer.concat(chunks).toString();

        const clearTimers = () => {
            clearTimeout(timeoutTimer);
            clearTimeout(killTimer);
            signal?.removeEventListener("abort", onAbort);
        };
        const fail = (error) => {
            if (settled) return;
            settled = true;
            clearTimers();
            reject(error);
        };
        const stopProcess = () => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.kill();
            killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill("SIGKILL");
                }
            }, 500);
            killTimer.unref();
        };
        const onAbort = () => {
            processError = new ProcessExecutionError(
                "Media process was aborted",
                {
                    code: "PROCESS_ABORTED",
                    stdout: getOutput(stdoutChunks),
                    stderr: getOutput(stderrChunks)
                }
            );
            stopProcess();
        };

        if (signal?.aborted) {
            fail(new ProcessExecutionError("Media process was aborted", {
                code: "PROCESS_ABORTED"
            }));
            return;
        }

        try {
            // Direct spawning keeps file paths and flags out of a shell.
            child = spawn(executable, args, {
                shell: false,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"]
            });
            activeProcesses.add(child);
        } catch (error) {
            fail(new ProcessExecutionError("Could not start media process", {
                code: "PROCESS_SPAWN_ERROR",
                cause: error
            }));
            return;
        }
        const capture = (stream) => (chunk) => {
            if (processError) return;
            const byteCount = chunk.length;
            if (bufferedBytes + byteCount > maxOutputBytes) {
                processError = new ProcessExecutionError(
                    "Media process output exceeded its configured limit",
                    {
                        code: "PROCESS_OUTPUT_LIMIT",
                        stdout: getOutput(stdoutChunks),
                        stderr: getOutput(stderrChunks)
                    }
                );
                stopProcess();
                return;
            }

            bufferedBytes += byteCount;
            if (stream === "stdout") stdoutChunks.push(chunk);
            else stderrChunks.push(chunk);

            const callback = stream === "stdout" ? onStdout : onStderr;
            if (callback) {
                callbackChain = callbackChain.then(() =>
                    callback(chunk.toString())
                ).catch((error) => {
                    processError = new ProcessExecutionError(
                        "Media process output handler failed",
                        {
                            code: "PROCESS_CALLBACK_ERROR",
                            stdout: getOutput(stdoutChunks),
                            stderr: getOutput(stderrChunks),
                            cause: error
                        }
                    );
                    stopProcess();
                });
            }
        };
        child.stdout.on("data", capture("stdout"));
        child.stderr.on("data", capture("stderr"));
        child.once("error", (error) => {
            activeProcesses.delete(child);
            fail(new ProcessExecutionError(
                `Could not run media process: ${error.message}`,
                {
                    code: "PROCESS_SPAWN_ERROR",
                    stdout: getOutput(stdoutChunks),
                    stderr: getOutput(stderrChunks),
                    cause: error
                }
            ));
        });
        child.once("close", async (exitCode) => {
            activeProcesses.delete(child);
            await callbackChain;
            if (settled) return;
            clearTimers();
            if (processError) {
                fail(processError);
            } else if (exitCode !== 0) {
                const stdout = getOutput(stdoutChunks);
                const stderr = getOutput(stderrChunks);
                fail(new ProcessExecutionError(
                    `Media process exited with code ${exitCode}: ${stderr.trim()}`,
                    { code: "PROCESS_EXIT_ERROR", exitCode, stdout, stderr }
                ));
            } else {
                settled = true;
                resolve({
                    stdout: getOutput(stdoutChunks),
                    stderr: getOutput(stderrChunks)
                });
            }
        });

        timeoutTimer = setTimeout(() => {
            processError = new ProcessExecutionError(
                `Media process exceeded its ${timeoutMs}ms timeout`,
                {
                    code: "PROCESS_TIMEOUT",
                    stdout: getOutput(stdoutChunks),
                    stderr: getOutput(stderrChunks)
                }
            );
            stopProcess();
        }, timeoutMs);
        timeoutTimer.unref();
        signal?.addEventListener("abort", onAbort, { once: true });
    });
};

export const runFFmpeg = (args, options) =>
    runProcess(FFMPEG_PATH, args, options);

export const runFFprobe = (args, options) =>
    runProcess(FFPROBE_PATH, args, options);
