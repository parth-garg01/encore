import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import type { ChildLike, SpawnLike, SpawnOptionsLike } from "../src/index.ts";

export interface FakeChild extends ChildLike {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: NodeJS.Signals | number | undefined;
  prompt: string;
}

export interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptionsLike;
  child: FakeChild;
}

/** A spawn double. `script` runs once the prompt was fully written to stdin; it never touches a real process. */
export function fakeSpawn(script: (child: FakeChild) => void): { spawn: SpawnLike; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawn: SpawnLike = (command, args, options) => {
    const child = new EventEmitter() as FakeChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = undefined;
    child.prompt = "";
    child.kill = (signal?: NodeJS.Signals | number) => {
      child.killed = signal ?? "SIGTERM";
      return true;
    };
    child.stdin.on("data", (chunk: Buffer) => {
      child.prompt += chunk.toString();
    });
    child.stdin.on("end", () => script(child));
    calls.push({ command, args, options, child });
    return child;
  };
  return { spawn, calls };
}

export function finishWith(child: FakeChild, stdout: string, code = 0, stderr = ""): void {
  if (stdout) child.stdout.write(stdout);
  if (stderr) child.stderr.write(stderr);
  child.stdout.end();
  child.stderr.end();
  child.emit("close", code, null);
}

/** A scripted model provider returning the given answers in order (the last repeats). */
export function scriptedProvider(answers: (string | Error)[], id = "scripted"): ModelProvider & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    calls,
    async generate(request: ModelRequest) {
      calls.push(request);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      if (answer === undefined) throw new Error("no scripted answer");
      if (answer instanceof Error) throw answer;
      return { content: answer };
    },
  };
}

export function budgetOf(n: number): { tryConsume(): boolean; remaining(): number; used: number } {
  let left = n;
  return {
    used: 0,
    tryConsume() {
      if (left <= 0) return false;
      left -= 1;
      this.used += 1;
      return true;
    },
    remaining: () => left,
  };
}
