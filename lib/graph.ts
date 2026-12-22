/**
 * Static graph: name→task indexes, refs validation and cycle detection among LITERAL refs.
 * DYNAMIC cycles (names coming out of templates) are cut at runtime with the calls guard
 * (ESPECIFICACION B) — like Task does.
 */
import { CycleError, SpecError } from './errors.ts';
import type { Taskfile } from './types.ts';

export type Graph = {
  /** declared dep → tasks that need it */
  dependents: Map<string, Set<string>>;
  /** deterministic order of names */
  names: string[];
};

/** buildGraph: public seam of this layer (see module header for the why) */

/** buildGraph: public seam of this layer (see module header for the why) */
export function buildGraph(tf: Taskfile): Graph {
  const dependents = new Map<string, Set<string>>();
  for (const task of Object.values(tf.tasks)) {
    for (const dep of task.deps ?? []) {
      if (!tf.tasks[dep.task]) throw new SpecError(`dep not found "${dep.task}"`, `tasks.${task.name}.deps`);
      (dependents.get(dep.task) ?? dependents.set(dep.task, new Set()).get(dep.task)!).add(task.name);
    }
    for (const step of task.cmds ?? []) {
      if (step.driver !== 'task-ref') continue;
      const target = String((step.args as { task?: string }).task ?? '');
      if (!tf.tasks[target]) throw new SpecError(`referenced task not found "${target}"`, `tasks.${task.name}.cmds`);
    }
  }
  return { dependents, names: Object.keys(tf.tasks).sort() };
}

/** DFS with colors; throws CycleError with the chain. Only covers static deps. */
export function assertNoStaticCycles(tf: Taskfile): void {
  const WHITE = 0; const GREY = 1; const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    const c = color.get(name) ?? WHITE;
    if (c === BLACK) return;
    if (c === GREY) throw new CycleError([...stack.slice(stack.indexOf(name)), name]);
    color.set(name, GREY);
    stack.push(name);
    for (const dep of tf.tasks[name]?.deps ?? []) visit(dep.task);
    stack.pop();
    color.set(name, BLACK);
  };
  for (const name of Object.keys(tf.tasks)) visit(name);
}

