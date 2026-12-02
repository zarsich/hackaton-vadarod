// Bounded external-tool runner for the document extractors. Only fixed Poppler
// commands and unzip are spawned by the handlers; arguments are built from constants
// and a temporary path, never from document content or a file name. All diagnostics
// stay in-process: the thrown error carries a stable code, never tool stdout/stderr.
import {execFile} from 'node:child_process';

// A hard wall-clock cap for any single tool call. Poppler on a hostile PDF can spin;
// this keeps one upload from holding a worker forever.
export const TOOL_TIMEOUT_MS = 10_000;
// Tool stdout is the extracted text; this is the absolute byte ceiling we are willing
// to buffer before the tool is killed (documents above it are treated as too large).
export const TOOL_MAX_STDOUT = 4 * 1024 * 1024;

export class ToolUnavailableError extends Error {
  constructor(tool) {
    super(`${tool} is not available`);
    this.name = 'ToolUnavailableError';
    this.code = 'tool_unavailable';
  }
}

export class ToolLimitError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ToolLimitError';
    this.code = reason;
  }
}

export class ToolFailureError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ToolFailureError';
    this.code = reason;
  }
}

// Wall-clock timers are owned by us rather than by execFile, so a killed tool cannot
// leave a detached child behind. `timeout` also acts as a second line of defence.
export function runTool(program, args, {
  timeout=TOOL_TIMEOUT_MS,maxStdout=TOOL_MAX_STDOUT,captureStderr=false,withDiagnostics=false,
}={}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = fn => value => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const child = execFile(program, args, {
      encoding: 'buffer',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: maxStdout,
      windowsHide: true,
      // A minimal, deterministic environment: no user locale or proxy hints leak into
      // the tool output and the call stays reproducible across machines.
      env: {LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PATH: process.env.PATH ?? ''}
    }, (error, stdout, stderr) => {
      const diagnostic=()=>stderr.subarray(0,4096).toString('utf8').toLowerCase();
      if (!error)return finish(resolve)(withDiagnostics?{stdout,diagnostic:diagnostic()}:stdout);
      if (error.code === 'ENOENT') return finish(reject)(new ToolUnavailableError(program));
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return finish(reject)(new ToolLimitError('too_large'));
      if (error.killed || error.signal === 'SIGKILL') return finish(reject)(new ToolLimitError('timeout'));
      // Exit code 1 from pdftotext/unzip means "could not process this file"; anything
      // else is still a processing failure from the caller's point of view. When
      // requested, the stderr text is attached so a caller can classify the failure;
      // it is never logged or forwarded by the module itself.
      const failure = new ToolFailureError('failed');
      if (captureStderr) failure.stderrLower = diagnostic();
      return finish(reject)(failure);
    });
    // Defensive kill: the execFile timeout is coarse, our own timer is exact.
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* the child is already gone */ }
      finish(reject)(new ToolLimitError('timeout'));
    }, timeout);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('close', () => clearTimeout(timer));
    child.once('error', error => {
      clearTimeout(timer);
      if (error && error.code === 'ENOENT') return finish(reject)(new ToolUnavailableError(program));
      finish(reject)(new ToolFailureError('failed'));
    });
  });
}
