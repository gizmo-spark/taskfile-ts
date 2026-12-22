/** Engine errors, with a path inside the spec for Task-style messages (line/column are added by the YAML loader). */
export class SpecError extends Error {
  readonly path: string;
  constructor(message: string, path = '', located = false) {
    super(path && !located ? `${message} (in ${path})` : message);
    this.name = 'SpecError';
    this.path = path;
  }
}

export class CycleError extends Error {
  readonly chain: string[];
  constructor(chain: string[]) {
    super(`dependency cycle: ${chain.join(' → ')}`);
    this.name = 'CycleError';
    this.chain = chain;
  }
}

/** Execution failure of a task (wrapper per level, TaskRunError style from go-task). */
export class TaskRunError extends Error {
  readonly task: string;
  readonly cause: unknown;
  constructor(task: string, cause: unknown) {
    super(`Failed to run task "${task}": ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'TaskRunError';
    this.task = task;
    this.cause = cause;
  }
}

